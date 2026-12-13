import { backOff } from 'exponential-backoff';
import { retryConfig } from '../../config';

export async function withRetries(attempt: () => Promise<void>) {
    // The first backOff call is the immediate retry.
    try {
        await attempt();
    } catch (error) {
        if (retryConfig.maxAttempts <= 1) throw error;
        await backOff(attempt, {
            numOfAttempts: retryConfig.maxAttempts - 1,
            startingDelay: retryConfig.baseDelayMs,
            maxDelay: retryConfig.maxDelayMs,
            jitter: 'full',
        });
    }
}
