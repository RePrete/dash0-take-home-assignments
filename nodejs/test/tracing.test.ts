import { logHandler } from '../src/logs/consumer/processor';
import { SpanStatusCode, trace } from '@opentelemetry/api';
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';
import request from 'supertest';
import { afterEach, expect, it, vi } from 'vitest';
import { InMemoryBroker, type LogMessage, NoopProducer } from '../src/logs/messaging';
import { startTracing, traceIngestion, traceProcessing, traceProcessingAttempt } from '../src/observability/tracing';
import { entry, logMessage, testApp } from './fixtures';

afterEach(() => {
    trace.disable();
    vi.useRealTimers();
    vi.restoreAllMocks();
});

it('warns once and continues accepting requests without an OTLP endpoint', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const sdk = startTracing();
    const { app } = testApp(vi.fn());
    await request(app).post('/logs/json').auth('one', { type: 'bearer' }).send([entry]).expect(202);
    await sdk.shutdown();
    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('OTEL_EXPORTER_OTLP_ENDPOINT'));
});

it('records HTTP responses and marks only server errors as errors', async () => {
    const exporter = new InMemorySpanExporter();
    const provider = new TracerProvider({
        spanProcessors: [new SimpleSpanProcessor({ exporter })],
    });
    trace.setGlobalTracerProvider(provider);
    const { app } = testApp(async () => { throw new Error('produce failure'); });
    const post = () => request(app).post('/logs/json');
    await post().send([entry]).expect(401);
    await post().auth('one', { type: 'bearer' }).send([entry]).expect(500);

    const spans = exporter.getFinishedSpans();
    expect(spans).toHaveLength(2);
    for (const [i, status] of [401, 500].entries()) {
        expect(spans[i].attributes).toStrictEqual({
            'http.request.method': 'POST',
            'http.route': '/logs/json',
            'http.response.status_code': status,
        });
        expect(spans[i].status.code).toBe(status === 500 ? SpanStatusCode.ERROR : SpanStatusCode.UNSET);
    }
    await provider.shutdown();
});

it('parents each processing span to the original ended request across retries and both batches', async () => {
    const exporter = new InMemorySpanExporter();
    const provider = new TracerProvider({
        spanProcessors: [new SimpleSpanProcessor({ exporter })],
    });
    trace.setGlobalTracerProvider(provider);
    const failure = new Error('processing failed');
    const process = vi.fn()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(failure)
        .mockRejectedValueOnce(failure)
        .mockResolvedValueOnce(undefined)
        .mockRejectedValue(failure);
    const broker = new InMemoryBroker<LogMessage>(1);
    const { app } = testApp(message => broker.produce(message));
    const post = () => request(app).post('/logs/json').auth('one', { type: 'bearer' });

    await post().send([entry, {}, { ...entry, level: 'Warn', meta: { service: 'api' } }]).expect(202);
    await post().send([null, { ...entry, level: 'ERROR' }]).expect(202);
    const requests = exporter.getFinishedSpans();
    expect(requests.map(span => span.name)).toEqual(['POST /logs/json', 'POST /logs/json']);
    for (const [i, span] of requests.entries()) {
        expect(span.attributes).toStrictEqual({
            'http.request.method': 'POST',
            'http.route': '/logs/json',
            'http.response.status_code': 202,
            'logs.accepted_count': 2 - i,
            'logs.rejected_count': 1,
        });
        expect(span.status.code).toBe(SpanStatusCode.UNSET);
    }
    expect(requests.every(span => span.ended && !span.parentSpanContext)).toBe(true);
    expect(requests[0].spanContext().traceId).not.toBe(requests[1].spanContext().traceId);

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    broker.consume(logHandler({ process }, new NoopProducer()));
    await vi.runAllTimersAsync();
    await broker.drain();
    await provider.forceFlush();
    const processingSpans = exporter.getFinishedSpans().slice(2);
    const children = processingSpans.filter(span => span.name === 'process log entry');
    const attempts = processingSpans.filter(span => span.name === 'process log entry attempt');
    expect(children).toHaveLength(3);
    expect(attempts).toHaveLength(process.mock.calls.length);
    const outcomes = [
        { parent: requests[0], level: 'info', retries: 0, exceptions: 0, status: SpanStatusCode.UNSET },
        { parent: requests[0], level: 'warn', retries: 2, exceptions: 2, status: SpanStatusCode.UNSET },
        { parent: requests[1], level: 'error', retries: 3, exceptions: 4, status: SpanStatusCode.ERROR },
    ];
    for (const [i, child] of children.entries()) {
        const { parent, level, retries, exceptions, status } = outcomes[i];
        expect(child.spanContext().traceId).toBe(parent.spanContext().traceId);
        expect(child.parentSpanContext?.spanId).toBe(parent.spanContext().spanId);
        expect(child.attributes).toStrictEqual({
            'log.level': level,
            ...(i === 1 && { 'log.service': 'api' }),
            'queue.depth': 2 - i,
            'worker.retry_count': retries,
        });
        expect(child.status.code).toBe(status);
        expect(child.events.map(event => event.name)).toEqual(Array(exceptions).fill('exception'));

        const childAttempts = attempts.filter(span => span.parentSpanContext?.spanId === child.spanContext().spanId);
        expect(childAttempts).toHaveLength(retries + 1);
        for (const [j, attempt] of childAttempts.entries()) {
            const failed = j < exceptions;
            expect(attempt.spanContext().traceId).toBe(child.spanContext().traceId);
            expect(attempt.attributes['worker.attempt']).toBe(j + 1);
            expect(attempt.status.code).toBe(failed ? SpanStatusCode.ERROR : SpanStatusCode.UNSET);
            expect(attempt.events.map(event => event.name)).toEqual(failed ? ['exception'] : []);
        }
    }
    await provider.shutdown();
});

it('keeps the first outcome when completion callbacks are called twice', async () => {
    const exporter = new InMemorySpanExporter();
    const provider = new TracerProvider({
        spanProcessors: [new SimpleSpanProcessor({ exporter })],
    });
    trace.setGlobalTracerProvider(provider);
    const requestDone = traceIngestion('POST', '/logs/json');
    const processingDone = traceProcessing({ entry, parent: requestDone.context }, 0);
    const attemptDone = traceProcessingAttempt(processingDone.context, 1);
    const error = new Error('late failure');

    attemptDone({ success: true });
    attemptDone({ success: false, error });
    processingDone({ success: true, retries: 0 });
    processingDone({ success: false, retries: 1, error });
    requestDone({ status: 202 });
    requestDone({ status: 500 });

    const spans = exporter.getFinishedSpans();
    expect(spans).toHaveLength(3);
    expect(spans.every(span => span.status.code === SpanStatusCode.UNSET)).toBe(true);
    expect(spans[1].events).toHaveLength(0);
    expect(spans[1].attributes['worker.retry_count']).toBe(0);
    expect(spans[2].attributes['http.response.status_code']).toBe(202);
    await provider.shutdown();
});

it('ends the failed processing span even if the DLQ rejects the entry', async () => {
    const exporter = new InMemorySpanExporter();
    const provider = new TracerProvider({
        spanProcessors: [new SimpleSpanProcessor({ exporter })],
    });
    trace.setGlobalTracerProvider(provider);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const handle = logHandler(
        { process: vi.fn().mockRejectedValue(new Error('processing failed')) },
        { produce: vi.fn().mockRejectedValue(new Error('DLQ unavailable')) },
    );
    const result = expect(handle(logMessage('hello'), 0)).rejects.toThrow('DLQ unavailable');
    await vi.runAllTimersAsync();
    await result;
    const spans = exporter.getFinishedSpans();
    expect(spans).toHaveLength(5);
    expect(spans[4].name).toBe('process log entry');
    expect(spans[4].status.code).toBe(SpanStatusCode.ERROR);
    await provider.shutdown();
});
