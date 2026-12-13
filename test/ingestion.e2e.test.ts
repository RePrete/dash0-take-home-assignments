import { SpanStatusCode } from '@opentelemetry/api';
import { describe, expect, it, vi } from 'vitest';
import { createTestService, entry } from './fixtures';

describe('Authentication and rate limiting', () => {
    it('rejects invalid credentials before parsing the body or consuming quota', async () => {
        const service = await createTestService({ capacity: 1 });
        for (const header of ['', 'Basic one', 'Bearer', 'Bearer unknown']) {
            const post = service.http.post('/logs/json').type('json');
            if (header) post.set('Authorization', header);
            await post.send('{').expect(401, { error: 'unauthorized' });
        }

        await service.sendLogs([entry]).expect(202);
        await service.drain();
        expect(service.output).toEqual([entry]);
    });

    it('limits each key independently and restores one request after two seconds', async () => {
        const service = await createTestService({ capacity: 1 });

        await service.sendLogs([entry], 'one').expect(202);
        await service.sendLogs([entry], 'one').expect(429).expect('Retry-After', '2');
        await service.sendLogs([entry], 'two').expect(202);
        await vi.advanceTimersByTimeAsync(1500);
        await service.sendLogs([entry], 'one').expect(429).expect('Retry-After', '1');
        await vi.advanceTimersByTimeAsync(500);
        await service.sendLogs([entry], 'one').expect(202);

        await service.drain();
        expect(service.output).toHaveLength(3);
    });
});

describe('Log ingestion', () => {
    it('returns 202 before the processing delay and writes sanitized JSON to stdout', async () => {
        const service = await createTestService();
        const raw = { ...entry, level: 'INFO', extra: true, meta: { host: 7, service: 'api' } };

        await service.sendLogs([raw]).expect(202, { accepted: 1, rejected: [] });
        await vi.advanceTimersByTimeAsync(99);
        expect(service.output).toEqual([]);
        await vi.advanceTimersByTimeAsync(1);
        expect(service.output).toEqual([{ ...entry, meta: { service: 'api' } }]);
    });

    it('rejects malformed, empty and oversized batches without processing any entries', async () => {
        const service = await createTestService();

        await service.sendLogs('{').expect(400, { error: 'Bad Request' });
        await service.sendLogs('{}').expect(400, { error: 'expected a non-empty array' });
        await service.sendLogs([]).expect(400, { error: 'expected a non-empty array' });
        await service.sendLogs(Array(101).fill(entry)).expect(413, { error: 'batch exceeds 100 entries' });
        await service.sendLogs(['a'.repeat(100 * 1024)]).expect(413, { error: 'Payload Too Large' });

        await service.drain();
        expect(service.attempts).toEqual([]);
        expect(service.validationDlq).toEqual([]);
    });

    it('processes valid entries and sends the original rejected entries to the validation DLQ', async () => {
        const service = await createTestService();
        const invalid = { ...entry, message: '', extra: true };
        const reason = 'message is required';

        await service.sendLogs([entry, invalid]).expect(202, {
            accepted: 1, rejected: [{ index: 1, reason }],
        });
        await service.sendLogs([null]).expect(422, {
            accepted: 0, rejected: [{ index: 0, reason: 'entry must be an object' }],
        });

        await service.drain();
        expect(service.output).toEqual([entry]);
        expect(service.validationDlq).toEqual([
            { entry: invalid, reason },
            { entry: null, reason: 'entry must be an object' },
        ]);
    });
});

describe('Log processing', () => {
    it('starts two logs in FIFO order and waits for a slot before starting the third', async () => {
        const service = await createTestService({ concurrency: 2 });
        const batch = ['first', 'second', 'third'].map(message => ({ ...entry, message }));

        await service.sendLogs(batch).expect(202);
        expect(service.attempts).toEqual(['first', 'second']);
        await vi.advanceTimersByTimeAsync(100);
        expect(service.attempts).toEqual(['first', 'second', 'third']);
        expect(service.output).toEqual(batch.slice(0, 2));

        await service.drain();
        expect(service.output).toEqual(batch);
    });

    it('retries immediately, backs off after the second failure and writes exactly once', async () => {
        const service = await createTestService({ failuresBeforeSuccess: 2 });
        vi.spyOn(Math, 'random').mockReturnValue(0.5);

        await service.sendLogs([entry]).expect(202);
        expect(service.attempts).toHaveLength(2);
        await vi.advanceTimersByTimeAsync(49);
        expect(service.attempts).toHaveLength(2);
        await vi.advanceTimersByTimeAsync(1);
        expect(service.attempts).toHaveLength(3);

        await service.drain();
        expect(service.output).toEqual([entry]);
        expect(service.processingDlq).toEqual([]);
    });

    it('stops after four failures and sends the last error to the processing DLQ once', async () => {
        const service = await createTestService({ failuresBeforeSuccess: 4 });

        await service.sendLogs([entry]).expect(202);
        await service.drain();

        expect(service.attempts).toHaveLength(4);
        expect(service.output).toEqual([]);
        expect(service.processingDlq).toEqual([{ entry, reason: 'failure 4' }]);
        const processing = service.spans.find(span => span.name === 'process log entry');
        expect(processing?.status.code).toBe(SpanStatusCode.ERROR);
        expect(processing?.events).toHaveLength(4);
    });
});

describe('Tracing', () => {
    it('links each accepted log to its request and records failed attempts even after recovery', async () => {
        const service = await createTestService({ failuresBeforeSuccess: 1 });
        await service.sendLogs([{ ...entry, meta: { service: 'api' } }, null]).expect(202);
        await service.sendLogs([entry]).expect(202);
        await service.drain();

        const requests = service.spans.filter(span => span.name === 'POST /logs/json');
        const logs = service.spans.filter(span => span.name === 'process log entry');
        expect(requests).toHaveLength(2);
        expect(logs).toHaveLength(2);
        expect(requests[0].attributes).toMatchObject({
            'http.response.status_code': 202, 'logs.accepted_count': 1, 'logs.rejected_count': 1,
        });
        for (const request of requests) {
            const children = logs.filter(log => log.parentSpanContext?.spanId === request.spanContext().spanId);
            expect(children).toHaveLength(1);
            expect(children[0].spanContext().traceId).toBe(request.spanContext().traceId);
        }

        const recovered = logs.find(log => log.attributes['log.service'] === 'api')!;
        expect(recovered.parentSpanContext?.spanId).toBe(requests[0].spanContext().spanId);
        expect(recovered.attributes).toMatchObject({
            'log.level': 'info', 'queue.depth': 0, 'worker.retry_count': 1,
        });
        expect(recovered.status.code).toBe(SpanStatusCode.UNSET);
        expect(recovered.events.map(event => event.name)).toEqual(['exception']);
        const attempts = service.spans.filter(span => span.parentSpanContext?.spanId === recovered.spanContext().spanId);
        expect(attempts.map(span => span.status.code)).toEqual([SpanStatusCode.ERROR, SpanStatusCode.UNSET]);
    });
});

describe('Shutdown', () => {
    it('drains active and queued logs before flushing telemetry', async () => {
        const service = await createTestService({ concurrency: 1 });
        const batch = [entry, { ...entry, message: 'queued' }];
        await service.sendLogs(batch).expect(202);

        const stopped = service.shutdown();
        await vi.advanceTimersByTimeAsync(100);
        expect(service.output).toEqual([entry]);
        expect(service.flush).not.toHaveBeenCalled();

        await vi.runAllTimersAsync();
        await stopped;
        expect(service.output).toEqual(batch);
        expect(service.flush).toHaveBeenCalledOnce();
    });
});
