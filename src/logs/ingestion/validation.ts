import { z } from 'zod';

const levelError = 'level must be debug, info, warn, error or fatal';
const timestamp = z.union([
    z.iso.datetime({ offset: true }),
    z.iso.datetime({ offset: true, precision: -1 }),
], { error: 'timestamp must be an ISO-8601 datetime with timezone' });

type JsonValue = z.output<ReturnType<typeof z.json>>;

// Express already parsed JSON. Keep arbitrary fields without rewriting nested objects.
const metadata = z.custom<Record<string, JsonValue>>(
    value => typeof value === 'object' && value !== null && !Array.isArray(value),
    { error: 'meta must be an object' },
).transform(({ host, service, ...fields }) => ({
    ...fields,
    ...(typeof host === 'string' && host.length > 0 && { host }),
    ...(typeof service === 'string' && service.length > 0 && { service }),
}));

export const logEntrySchema = z.object({
    timestamp,
    level: z.string({ error: levelError }).toLowerCase()
        .pipe(z.enum(['debug', 'info', 'warn', 'error', 'fatal'], { error: levelError })),
    message: z.string({ error: 'message is required' }).min(1, 'message is required'),
    meta: metadata.optional(),
}, { error: 'entry must be an object' }).transform(({ meta, ...entry }) => ({
    ...entry,
    ...(meta && Object.keys(meta).length > 0 && { meta }),
}));

type RejectedEntry = { index: number; entry: unknown; reason: string };

type BatchValidationResult =
    | { success: false; error: 'invalid_batch' | 'batch_too_large' }
    | { success: true; accepted: z.output<typeof logEntrySchema>[]; rejected: RejectedEntry[] };

export function validateBatch(body: unknown): BatchValidationResult {
    if (!Array.isArray(body) || body.length === 0) {
        return { success: false, error: 'invalid_batch' };
    }
    if (body.length > 100) {
        return { success: false, error: 'batch_too_large' };
    }

    const accepted: z.output<typeof logEntrySchema>[] = [];
    const rejected: RejectedEntry[] = [];
    for (const [index, entry] of body.entries()) {
        const result = logEntrySchema.safeParse(entry);
        if (result.success) {
            accepted.push(result.data);
        } else {
            rejected.push({ index, entry, reason: result.error.issues[0].message });
        }
    }
    return { success: true, accepted, rejected };
}
