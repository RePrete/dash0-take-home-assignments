import { createApp } from './app';
import { InMemoryApiKeyStore } from './auth/apiKeyStore';
import { loadConfig } from './config';
import { logHandler, StdoutLogProcessor } from './logs/consumer/processor';
import { InMemoryBroker, type LogMessage, NoopProducer } from './logs/messaging';
import { startTracing } from './observability/tracing';
import { InMemoryTokenBucketRateLimiter } from './rateLimit/tokenBucketRateLimiter';
import { shutdown } from './shutdown';

const config = loadConfig();
const sdk = startTracing(config.OTEL_EXPORTER_OTLP_ENDPOINT);
const processor = new StdoutLogProcessor(config.PROCESSING_DELAY_MS);
const broker = new InMemoryBroker<LogMessage>(config.WORKER_CONCURRENCY);
broker.consume(logHandler(processor, new NoopProducer()));

const app = createApp({
    apiKeysStore: new InMemoryApiKeyStore(config.API_KEYS),
    rateLimiter: new InMemoryTokenBucketRateLimiter(config.RATE_LIMIT_CAPACITY, config.RATE_LIMIT_REFILL_PER_SECOND),
    validationDlq: new NoopProducer(),
    producer: broker,
});

export const server = app.listen(config.PORT);

// The process manager and Makefile can both signal the same server.
let stopping = false;
function stop() {
    if (stopping) return;
    stopping = true;
    shutdown(server, broker, () => sdk.shutdown()).catch(error => {
        console.error('Shutdown failed', error);
        process.exitCode = 1;
    });
}

process.on('SIGINT', stop);
process.on('SIGTERM', stop);
