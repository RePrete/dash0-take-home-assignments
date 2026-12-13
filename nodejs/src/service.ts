import { createApp } from './app';
import { InMemoryApiKeyStore } from './auth/apiKeyStore';
import type { loadConfig } from './config';
import { logHandler } from './logs/consumer/handler';
import { type LogProcessor, StdoutLogProcessor } from './logs/consumer/processor';
import {
    createInMemoryQueue, WorkerPool, NoopProducer,
    type DeadLetter, type LogMessage, type Producer,
} from './logs/messaging';
import type { SanitizedLogEntry } from './logs/types';
import { InMemoryTokenBucketRateLimiter } from './rateLimit/tokenBucketRateLimiter';

interface ServiceOptions {
    processor?: LogProcessor;
    validationDlq?: Producer<DeadLetter<unknown>>;
    processingDlq?: Producer<DeadLetter<SanitizedLogEntry>>;
}

export function createService(config: ReturnType<typeof loadConfig>, options: ServiceOptions = {}) {
    const processor = options.processor ?? new StdoutLogProcessor(config.PROCESSING_DELAY_MS);
    const { producer, consumer } = createInMemoryQueue<LogMessage>();
    const workerPool = new WorkerPool(
        consumer,
        config.WORKER_CONCURRENCY,
        logHandler(processor, options.processingDlq ?? new NoopProducer()),
    );
    const app = createApp({
        apiKeysStore: new InMemoryApiKeyStore(config.API_KEYS),
        rateLimiter: new InMemoryTokenBucketRateLimiter(config.RATE_LIMIT_CAPACITY, config.RATE_LIMIT_REFILL_PER_SECOND),
        validationDlq: options.validationDlq ?? new NoopProducer(),
        producer,
    });
    workerPool.start();
    return { app, workerPool };
}
