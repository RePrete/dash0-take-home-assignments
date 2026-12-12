import { once } from 'node:events';
import { createServer } from 'node:http';
import { afterEach, expect, it, vi } from 'vitest';
import { logHandler, StdoutLogProcessor } from '../src/logs/consumer/processor';
import { InMemoryBroker, type LogMessage, NoopProducer } from '../src/logs/messaging';
import { shutdown } from '../src/shutdown';
import { logMessage } from './fixtures';

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

it('closes the listener, drains active, retrying and queued entries, then flushes', async () => {
    const server = createServer().listen(0, '127.0.0.1');
    await once(server, 'listening');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const processor = new StdoutLogProcessor(20);
    const attempt = vi.spyOn(processor, 'process')
        .mockRejectedValueOnce(new Error('one'))
        .mockImplementationOnce(async () => {
            await new Promise(resolve => setTimeout(resolve, 100));
        })
        .mockRejectedValueOnce(new Error('two'));
    const broker = new InMemoryBroker<LogMessage>(2);
    broker.consume(logHandler(processor, new NoopProducer()));
    for (const message of ['retrying', 'active', 'queued']) await broker.produce(logMessage(message));
    await vi.advanceTimersByTimeAsync(5);
    expect(attempt).toHaveBeenCalledTimes(3);

    const flush = vi.fn().mockResolvedValue(undefined);
    const done = shutdown(server, broker, flush);
    expect(server.listening).toBe(false);
    await vi.advanceTimersByTimeAsync(90);
    expect(log).toHaveBeenCalledTimes(2);
    expect(flush).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5);
    await done;
    expect(flush).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
});

it('forces exit after five seconds if the consumer stalls', async () => {
    const server = createServer().listen(0, '127.0.0.1');
    await once(server, 'listening');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    const drain = vi.fn(() => new Promise<void>(() => {}));
    const flush = vi.fn();
    void shutdown(server, { drain }, flush);
    await vi.advanceTimersByTimeAsync(4999);
    expect(drain).toHaveBeenCalledOnce();
    expect(exit).not.toHaveBeenCalled();
    expect(() => vi.advanceTimersByTime(1)).toThrow('exit');
    expect(exit).toHaveBeenCalledWith(1);
    expect(flush).not.toHaveBeenCalled();
});
