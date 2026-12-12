import type { Context } from '@opentelemetry/api';
import { backOff } from 'exponential-backoff';
import { retryConfig } from '../../config';
import { traceProcessing, traceProcessingAttempt } from '../../observability/tracing';
import type { DeadLetter, LogMessage, Producer } from '../messaging';
import type { SanitizedLogEntry } from '../types';

export interface LogProcessor {
    process(entry: SanitizedLogEntry): Promise<void>;
}

export class StdoutLogProcessor implements LogProcessor {
    constructor(private readonly delayMs: number) {}

    async process(entry: SanitizedLogEntry): Promise<void> {
        await new Promise(resolve => setTimeout(resolve, this.delayMs));
        console.log(JSON.stringify(entry));
    }
}

type ProcessingDlq = Producer<DeadLetter<SanitizedLogEntry>>;

function asError(cause: unknown): Error {
    return cause instanceof Error ? cause : new Error(String(cause));
}

async function processAttempt(processor: LogProcessor, entry: SanitizedLogEntry, parent: Context, attempt: number) {
    const finish = traceProcessingAttempt(parent, attempt);
    try {
        await finish.run(() => processor.process(entry));
    } catch (cause) {
        const error = asError(cause);
        finish({ success: false, error });
        throw error;
    }
    finish({ success: true });
}

async function withRetries(attempt: () => Promise<void>) {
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

async function handleLog(processor: LogProcessor, dlq: ProcessingDlq, item: LogMessage, depth: number) {
    const finish = traceProcessing(item, depth);
    let attempts = 0;
    let failure: Error | undefined;
    try {
        await withRetries(() => processAttempt(processor, item.entry, finish.context, ++attempts));
    } catch (cause) {
        failure = asError(cause);
        await dlq.produce({ entry: item.entry, reason: failure.message });
    } finally {
        const retries = attempts - 1;
        finish(failure ? { success: false, retries, error: failure } : { success: true, retries });
    }
}

export function logHandler(processor: LogProcessor, dlq: ProcessingDlq) {
    return handleLog.bind(null, processor, dlq);
}
