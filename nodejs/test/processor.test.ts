import { setImmediate } from 'node:timers/promises';
import { afterEach, expect, it, vi } from 'vitest';
import { logHandler, StdoutLogProcessor } from '../src/logs/consumer/processor';
import { InMemoryBroker, type LogMessage } from '../src/logs/messaging';
import { entry, logMessage } from './fixtures';

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

it('picks up FIFO and waits for a slot even if the second entry finishes first', async () => {
    const releases: Array<() => void> = [];
    const pickups: [string, number][] = [];
    const broker = new InMemoryBroker<LogMessage>(2);
    for (const name of ['first', 'second', 'third']) await broker.produce(logMessage(name));
    broker.consume(async ({ entry }, depth) => {
        pickups.push([entry.message, depth]);
        await new Promise<void>(resolve => releases.push(resolve));
    });
    await setImmediate();
    expect(pickups).toEqual([['first', 2], ['second', 1]]);
    releases[1]();
    await setImmediate();
    expect(pickups[2]).toEqual(['third', 0]);
    releases[0]();
    releases[2]();
    await broker.drain();
    await broker.drain();
});

it('writes one JSON line after the configured delay', async () => {
    vi.useFakeTimers();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const processor = new StdoutLogProcessor(100);

    const work = processor.process(entry);
    await vi.advanceTimersByTimeAsync(99);
    expect(log).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await work;
    expect(log.mock.calls).toEqual([[JSON.stringify(entry)]]);
});

it('retries immediately, then with jitter, and stops on the first success', async () => {
    vi.useFakeTimers();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const dlq = { produce: vi.fn() };
    const processor = new StdoutLogProcessor(10);
    const attempt = vi.spyOn(processor, 'process')
        .mockRejectedValueOnce(new Error('first'))
        .mockRejectedValueOnce(new Error('second'));

    const work = logHandler(processor, dlq)(logMessage('hello'), 0);
    await vi.advanceTimersByTimeAsync(1);
    expect(attempt).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(48);
    expect(attempt).toHaveBeenCalledTimes(2);
    await vi.runAllTimersAsync();
    await work;
    expect(attempt).toHaveBeenCalledTimes(3);
    expect(log.mock.calls).toEqual([[JSON.stringify(entry)]]);
    expect(dlq.produce).not.toHaveBeenCalled();
});

it('sends the last failure to the DLQ once with no fifth attempt or output', async () => {
    vi.useFakeTimers();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const dlq = { produce: vi.fn() };
    const attempt = vi.fn()
        .mockRejectedValueOnce(new Error('first'))
        .mockRejectedValue(new Error('output unavailable'));
    const processor = { process: attempt };

    const work = logHandler(processor, dlq)(logMessage('hello'), 0);
    await vi.runAllTimersAsync();
    await work;
    expect(attempt).toHaveBeenCalledTimes(4);
    expect(log).not.toHaveBeenCalled();
    expect(dlq.produce).toHaveBeenCalledExactlyOnceWith({ entry, reason: 'output unavailable' });
});
