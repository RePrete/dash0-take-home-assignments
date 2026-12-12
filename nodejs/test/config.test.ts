import { expect, it } from 'vitest';
import { envSchema } from '../src/config';

it('trims and deduplicates API keys and applies the service defaults', () => {
    expect(envSchema.parse({ API_KEYS: ' one, , two ,one, ' })).toEqual({
        API_KEYS: new Set(['one', 'two']),
        PORT: 3003,
        RATE_LIMIT_CAPACITY: 10,
        RATE_LIMIT_REFILL_PER_SECOND: 10,
        WORKER_CONCURRENCY: 5,
        PROCESSING_DELAY_MS: 100,
    });
});

it.each([
    ['API_KEYS', undefined],
    ['API_KEYS', ' , , '],
    ['PORT', '3003abc'],
    ['PORT', '65536'],
    ['RATE_LIMIT_CAPACITY', '0'],
    ['RATE_LIMIT_REFILL_PER_SECOND', '-1'],
    ['WORKER_CONCURRENCY', '1.2'],
    ['PROCESSING_DELAY_MS', '0'],
    ['OTEL_EXPORTER_OTLP_ENDPOINT', 'invalid-url'],
])('rejects invalid %s (%s)', (key, value) => {
    expect(() => envSchema.parse({ API_KEYS: 'one', [key]: value })).toThrow(key);
});

it.each(['', 'http://localhost:4318', 'http://127.0.0.1:4318', 'https://otlp.example.com'])(
    'accepts disabled or HTTP(S) trace export (%s)', endpoint => {
        expect(envSchema.parse({
            API_KEYS: 'test',
            OTEL_EXPORTER_OTLP_ENDPOINT: endpoint,
        }).OTEL_EXPORTER_OTLP_ENDPOINT).toBe(endpoint);
    },
);
