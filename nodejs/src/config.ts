import dotenv from 'dotenv';
import { z } from 'zod';

const positiveInteger = z.string().regex(/^\d+$/, 'Expected an integer')
    .transform(Number).pipe(z.int().positive());

const decimal = z.string().trim().min(1).transform(Number);

export const envSchema = z.object({
    PORT: positiveInteger.pipe(z.number().max(65535)).default(3003),
    API_KEYS: z.string()
        .transform(value => new Set(value.split(',').map(key => key.trim()).filter(Boolean)))
        .refine(keys => keys.size > 0, 'At least one API key is required'),
    RATE_LIMIT_CAPACITY: positiveInteger.default(10),
    RATE_LIMIT_REFILL_PER_SECOND: decimal.pipe(z.number().positive().max(Number.MAX_SAFE_INTEGER)).default(10),
    WORKER_CONCURRENCY: positiveInteger.default(5),
    PROCESSING_DELAY_MS: positiveInteger.pipe(z.number().max(2_147_483_647)).default(100),
    OTEL_EXPORTER_OTLP_ENDPOINT: z.url({ protocol: /^https?$/ }).or(z.literal('')).optional(),
    OTEL_EXPORTER_OTLP_HEADERS: z.string().optional(),
});

export function loadConfig() {
    dotenv.config({ quiet: true });
    const result = envSchema.safeParse(process.env);
    if (!result.success) {
        throw new Error(`Invalid environment configuration\n${z.prettifyError(result.error)}`);
    }
    return result.data;
}

// Kept as code-side config intentionally.
export const retryConfig = {
    maxAttempts: 4,
    baseDelayMs: 100,
    maxDelayMs: 1000,
};
