import { ROOT_CONTEXT } from '@opentelemetry/api';
import { createApp } from '../src/app';
import { InMemoryApiKeyStore } from '../src/auth/apiKeyStore';
import { vi } from 'vitest';
import type { LogMessage, Producer } from '../src/logs/messaging';
import type { SanitizedLogEntry } from '../src/logs/types';
import type { RateLimiter } from '../src/rateLimit/rateLimiter';
import { InMemoryTokenBucketRateLimiter } from '../src/rateLimit/tokenBucketRateLimiter';

export const entry: SanitizedLogEntry = {
    timestamp: '2024-11-01T12:00:00Z',
    level: 'info',
    message: 'hello',
};

export function logMessage(message: string): LogMessage {
    return { entry: { ...entry, message }, parent: ROOT_CONTEXT };
}

export function testApp(produce: Producer<LogMessage>['produce'], rateLimiter: RateLimiter = new InMemoryTokenBucketRateLimiter(10, 10)) {
    const validationDlq = { produce: vi.fn() };
    const app = createApp({
        apiKeysStore: new InMemoryApiKeyStore(new Set(['one', 'two'])),
        rateLimiter,
        validationDlq,
        producer: { produce },
    });
    return { app, validationDlq };
}
