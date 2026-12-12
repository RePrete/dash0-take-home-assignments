import type { Context } from '@opentelemetry/api';
import type { SanitizedLogEntry } from './types';

export type LogMessage = { entry: SanitizedLogEntry; parent: Context };
export type DeadLetter<T> = { entry: T; reason: string };

export interface Producer<T> {
    write(message: T): Promise<void>;
}

type Handler<T> = (message: T, depth: number) => Promise<void>;

export interface Consumer {
    start(): void;
    drain(): Promise<void>;
}

type Delivery<T> = { message: T; depth: number };

export class InMemoryBroker<T> implements Producer<T> {
    private readonly messages: T[] = [];
    private readonly readers = new Set<(delivery: Delivery<T>) => void>();

    async write(message: T): Promise<void> {
        const reader = this.readers.values().next().value;
        if (reader) reader({ message, depth: 0 });
        else this.messages.push(message);
    }

    async read(signal?: AbortSignal): Promise<Delivery<T> | undefined> {
        // Drain buffered messages even after the consumer stops waiting for new ones.
        if (this.messages.length) {
            const message = this.messages.shift()!;
            return { message, depth: this.messages.length };
        }
        if (signal?.aborted) return undefined;

        return new Promise(resolve => {
            const cancel = () => {
                this.readers.delete(deliver);
                resolve(undefined);
            };
            const deliver = (delivery: Delivery<T>) => {
                this.readers.delete(deliver);
                signal?.removeEventListener('abort', cancel);
                resolve(delivery);
            };
            this.readers.add(deliver);
            signal?.addEventListener('abort', cancel, { once: true });
        });
    }
}

export class InMemoryConsumer<T> implements Consumer {
    private readonly stopping = new AbortController();
    private readonly loops: Promise<void>[] = [];

    constructor(
        private readonly broker: InMemoryBroker<T>,
        private readonly concurrency: number,
        private readonly handler: Handler<T>,
    ) {
        if (!Number.isInteger(concurrency) || concurrency < 1) {
            throw new RangeError('Concurrency must be a positive integer');
        }
    }

    start(): void {
        if (this.loops.length) return;
        for (let i = 0; i < this.concurrency; i++) {
            this.loops.push(this.consume());
        }
    }

    private async consume(): Promise<void> {
        while (true) {
            const delivery = await this.broker.read(this.stopping.signal);
            if (!delivery) return;
            try {
                await this.handler(delivery.message, delivery.depth);
            } catch (error) {
                console.error('Log handler failed', error);
            }
        }
    }

    async drain(): Promise<void> {
        this.stopping.abort();
        await Promise.all(this.loops);
    }
}

export class NoopProducer<T> implements Producer<T> {
    async write(_message: T): Promise<void> {
        // The example DLQ discards messages without retaining their payloads.
    }
}
