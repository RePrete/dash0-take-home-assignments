import type { Context } from '@opentelemetry/api';
import { queue } from 'async';
import type { SanitizedLogEntry } from './types';

export type LogMessage = { entry: SanitizedLogEntry; parent: Context };
export type DeadLetter<T> = { entry: T; reason: string };

export interface Producer<T> {
    produce(message: T): Promise<void>;
}

type Handler<T> = (message: T, depth: number) => Promise<void>;

export interface Consumer<T> {
    consume(handler: Handler<T>): void;
    drain(): Promise<void>;
}

export class InMemoryBroker<T> implements Producer<T>, Consumer<T> {
    private readonly pending;
    private handler?: Handler<T>;

    constructor(concurrency: number) {
        this.pending = queue<T>(async message => {
            await this.handler!(message, this.pending.length());
        }, concurrency);
        this.pending.pause();
    }

    async produce(message: T): Promise<void> {
        // Acknowledge acceptance without waiting for processing.
        void this.pending.push(message);
    }

    consume(handler: Handler<T>): void {
        if (this.handler) throw new Error('Consumer already registered');
        this.handler = handler;
        this.pending.resume();
    }

    async drain(): Promise<void> {
        if (!this.pending.idle()) await this.pending.drain();
    }
}

export class NoopProducer<T> implements Producer<T> {
    async produce(_message: T): Promise<void> {
        // The example DLQ discards messages without retaining their payloads.
    }
}
