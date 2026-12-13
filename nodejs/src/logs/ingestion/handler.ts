import type { Context } from '@opentelemetry/api';
import type { RequestHandler } from 'express';
import { ApiError } from '../../errors';
import type { DeadLetter, LogMessage, Producer } from '../messaging';
import { validateBatch } from './validation';

export interface IngestionDependencies {
    producer: Producer<LogMessage>;
    validationDlq: Producer<DeadLetter<unknown>>;
}

export function ingestLogs({ producer, validationDlq }: IngestionDependencies): RequestHandler {
    return async (req, res, next) => {
        try {
            const batch = validateBatch(req.body);
            if (!batch.success) {
                throw batch.error === 'batch_too_large'
                    ? new ApiError(413, 'batch exceeds 100 entries')
                    : new ApiError(400, 'expected a non-empty array');
            }

            const parent: Context = res.locals.ingestionContext;
            for (const entry of batch.accepted) {
                await producer.produce({ entry, parent });
            }
            for (const { entry, reason } of batch.rejected) {
                await validationDlq.produce({ entry, reason });
            }

            const accepted = batch.accepted.length;
            const rejected = batch.rejected.map(({ index, reason }) => ({ index, reason }));
            res.locals.ingestionCounts = { accepted, rejected: rejected.length };
            res.status(accepted > 0 ? 202 : 422).json({ accepted, rejected });
        } catch (error) {
            next(error);
        }
    };
}
