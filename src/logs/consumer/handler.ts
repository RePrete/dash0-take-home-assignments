import type { Context } from '@opentelemetry/api';
import { traceProcessing, traceProcessingAttempt } from '../../observability/tracing';
import type { DeadLetter, LogMessage, Producer } from '../messaging';
import type { SanitizedLogEntry } from '../types';
import type { LogProcessor } from './processor';
import { withRetries } from './retry';

type ProcessingDlq = Producer<DeadLetter<SanitizedLogEntry>>;

export function logHandler(processor: LogProcessor, dlq: ProcessingDlq) {
    return (item: LogMessage, depth: number) => handleLog(processor, dlq, item, depth);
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
