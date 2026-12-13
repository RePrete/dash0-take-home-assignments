import type { ErrorRequestHandler } from 'express';
import { STATUS_CODES } from 'node:http';

export class ApiError extends Error {
    constructor(readonly status: number, message: string) {
        super(message);
    }
}

export const errorHandler: ErrorRequestHandler = (error, _req, res, next) => {
    if (res.headersSent) return next(error);

    if (error instanceof ApiError) {
        res.status(error.status).json({ error: error.message });
        return;
    }

    // Body parser errors can include the original request body.
    const status = error.status >= 400 && error.status < 500 ? error.status : 500;
    res.status(status).json({ error: STATUS_CODES[status] });
};
