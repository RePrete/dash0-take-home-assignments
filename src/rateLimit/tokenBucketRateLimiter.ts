import { TokenBucket } from 'limiter';
import type { RateLimitDecision, RateLimiter } from './rateLimiter';

export class InMemoryTokenBucketRateLimiter implements RateLimiter {
    private readonly buckets = new Map<string, TokenBucket>();

    constructor(
        private readonly capacity: number,
        private readonly refillPerSecond: number,
    ) {}

    async tryConsume(key: string): Promise<RateLimitDecision> {
        let bucket = this.buckets.get(key);
        if (!bucket) {
            bucket = new TokenBucket({
                bucketSize: this.capacity,
                tokensPerInterval: this.refillPerSecond,
                interval: 'second',
            });
            bucket.content = this.capacity;
            this.buckets.set(key, bucket);
        }

        if (bucket.tryRemoveTokens(1)) return { allowed: true };
        return { allowed: false, retryAfterMs: bucket.getWaitTime(1) };
    }
}
