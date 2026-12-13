import type { RequestHandler } from 'express';
import { ApiError } from '../errors';
import type { RateLimiter } from './rateLimiter';

export function rateLimit(limiter: RateLimiter): RequestHandler {
    return async (_req, res, next) => {
        try {
            const decision = await limiter.tryConsume(res.locals.apiKey);
            if (decision.allowed) return next();

            const seconds = Math.max(1, Math.ceil(decision.retryAfterMs / 1000));
            res.set('Retry-After', String(seconds));
            next(new ApiError(429, 'rate limit exceeded'));
        } catch (error) {
            next(error);
        }
    };
}
