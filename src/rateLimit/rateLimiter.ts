export type RateLimitDecision =
    | { allowed: true }
    | { allowed: false; retryAfterMs: number };

export interface RateLimiter {
    /** Atomically check quota and consume one request if allowed. */
    tryConsume(key: string): Promise<RateLimitDecision>;
}
