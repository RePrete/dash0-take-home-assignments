import type { RequestHandler } from 'express';
import { ApiError } from '../errors';
import type { ApiKeyStore } from './apiKeyStore';

export function authenticate(store: ApiKeyStore): RequestHandler {
    return async (req, res, next) => {
        const token = /^Bearer\s+(.+)$/i.exec(req.get('Authorization') ?? '')?.[1].trim();
        try {
            if (!token || !await store.has(token)) {
                return next(new ApiError(401, 'unauthorized'));
            }
            res.locals.apiKey = token;
            next();
        } catch (error) {
            next(error);
        }
    };
}
