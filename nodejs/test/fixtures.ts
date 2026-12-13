import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { parse } from 'dotenv';
import { trace } from '@opentelemetry/api';
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';
import request from 'supertest';
import { onTestFinished, vi } from 'vitest';
import { envSchema } from '../src/config';
import { StdoutLogProcessor } from '../src/logs/consumer/processor';
import type { DeadLetter } from '../src/logs/messaging';
import type { SanitizedLogEntry } from '../src/logs/types';
import { createService } from '../src/service';
import { shutdown } from '../src/shutdown';

export const entry = { timestamp: '2024-11-01T12:00:00Z', level: 'info', message: 'hello' };

const defaults = envSchema.parse(parse(readFileSync('.env.e2e')));

interface TestOptions {
    capacity?: number;
    concurrency?: number;
    failuresBeforeSuccess?: number;
}

export async function createTestService(options: TestOptions = {}) {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const config = {
        ...defaults,
        RATE_LIMIT_CAPACITY: options.capacity ?? defaults.RATE_LIMIT_CAPACITY,
        WORKER_CONCURRENCY: options.concurrency ?? defaults.WORKER_CONCURRENCY,
    };

    const exporter = new InMemorySpanExporter();
    const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
    trace.setGlobalTracerProvider(provider);

    const output: SanitizedLogEntry[] = [];
    vi.spyOn(console, 'log').mockImplementation(line => output.push(JSON.parse(line)));
    const processor = new StdoutLogProcessor(config.PROCESSING_DELAY_MS);
    const process = vi.spyOn(processor, 'process');
    for (let i = 1; i <= (options.failuresBeforeSuccess ?? 0); i++) {
        process.mockRejectedValueOnce(new Error(`failure ${i}`));
    }

    const validationDlq: DeadLetter<unknown>[] = [];
    const processingDlq: DeadLetter<SanitizedLogEntry>[] = [];
    const { app, workerPool } = createService(config, {
        processor,
        validationDlq: { async produce(item) { validationDlq.push(item); } },
        processingDlq: { async produce(item) { processingDlq.push(item); } },
    });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const http = request(server);
    const flush = vi.fn(() => provider.forceFlush());

    onTestFinished(async () => {
        if (server.listening) server.close();
        await vi.runAllTimersAsync();
        await workerPool.drain();
        await provider.shutdown();
        trace.disable();
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    return {
        http, output, validationDlq, processingDlq, flush,
        sendLogs: (body: unknown[] | string, key = 'one') =>
            http.post('/logs/json').auth(key, { type: 'bearer' }).type('json').send(body),
        get attempts() { return process.mock.calls.map(([log]) => log.message); },
        get spans() { return exporter.getFinishedSpans(); },
        async drain() {
            await vi.runAllTimersAsync();
            await workerPool.drain();
        },
        shutdown: () => shutdown(server, workerPool, flush),
    };
}
