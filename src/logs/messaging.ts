import { Readable } from 'node:stream';
import type { Context } from '@opentelemetry/api';
import type { SanitizedLogEntry } from './types';

export type LogMessage = { entry: SanitizedLogEntry; parent: Context };
export type DeadLetter<T> = { entry: T; reason: string };

type Delivery<T> = { message: T; depth: number };
type Handler<T> = (message: T, depth: number) => Promise<void>;

export interface Producer<T> {
    produce(message: T): Promise<void>;
}

export interface Consumer<T> {
    consume(): AsyncIterable<Delivery<T>>;
    close(): void;
}

export interface Workers {
    start(): void;
    drain(): Promise<void>;
}

export function createInMemoryQueue<T extends object>() {
    // The producer pushes entries as they arrive, so the stream has nothing to pull.
    const stream = new Readable({ objectMode: true, read() {} });
    let closed = false;

    const producer: Producer<T> = {
        async produce(message) {
            if (closed) throw new Error('Queue is closed');
            stream.push(message);
        },
    };

    async function* deliveries(): AsyncGenerator<Delivery<T>> {
        for await (const message of stream) {
            yield { message, depth: stream.readableLength };
        }
    }

    // All workers share one iterator so each message goes to exactly one worker.
    const sharedIterator = deliveries();
    const consumer: Consumer<T> = {
        consume: () => sharedIterator,
        close() {
            if (closed) return;
            closed = true;
            stream.push(null);
        },
    };

    return { producer, consumer };
}

export class WorkerPool<T> implements Workers {
    private readonly workerTasks: Promise<void>[] = [];

    constructor(
        private readonly consumer: Consumer<T>,
        private readonly concurrency: number,
        private readonly handler: Handler<T>,
    ) {
        if (!Number.isInteger(concurrency) || concurrency < 1) {
            throw new RangeError('Concurrency must be a positive integer');
        }
    }

    start(): void {
        if (this.workerTasks.length) return;
        for (let i = 0; i < this.concurrency; i++) {
            // Each task processes one message at a time.
            this.workerTasks.push(this.runWorker());
        }
    }

    private async runWorker(): Promise<void> {
        for await (const delivery of this.consumer.consume()) {
            try {
                await this.handler(delivery.message, delivery.depth);
            } catch (error) {
                console.error('Log handler failed', error);
            }
        }
    }

    async drain(): Promise<void> {
        this.consumer.close();
        await Promise.all(this.workerTasks);
    }
}

export class NoopProducer<T> implements Producer<T> {
    async produce(_message: T): Promise<void> {
        // The example DLQ discards messages without retaining their payloads.
    }
}
