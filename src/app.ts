import express from 'express';
import type { ApiKeyStore } from './auth/apiKeyStore';
import { authenticate } from './auth/authMiddleware';
import { ApiError, errorHandler } from './errors';
import { ingestLogs, type IngestionDependencies } from './logs/ingestion/handler';
import { traceIngestionRequest } from './observability/tracing';
import { rateLimit } from './rateLimit/rateLimitMiddleware';
import type { RateLimiter } from './rateLimit/rateLimiter';

interface AppDependencies extends IngestionDependencies {
    apiKeysStore: ApiKeyStore;
    rateLimiter: RateLimiter;
}

export function createApp(deps: AppDependencies) {
    const app = express();

    app.get('/health', (_req, res) => {
        res.json({ status: 'ok' });
    });

    app.post('/logs/json',
        traceIngestionRequest,
        authenticate(deps.apiKeysStore),
        rateLimit(deps.rateLimiter),
        express.json(),
        ingestLogs(deps),
    );

    app.use((_req, _res, next) => next(new ApiError(404, 'not found')));
    app.use(errorHandler);
    return app;
}
