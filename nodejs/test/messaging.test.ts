import { expect, it } from 'vitest';
import { createInMemoryQueue, WorkerPool } from '../src/logs/messaging';

it('buffers entries before workers start and drains each entry once in FIFO order', async () => {
    const { producer, consumer } = createInMemoryQueue<{ id: number }>();
    const entries = Array.from({ length: 100 }, (_, id) => ({ id }));
    for (const entry of entries) await producer.produce(entry);

    const received: { id: number; depth: number }[] = [];
    const workerPool = new WorkerPool(consumer, 5, async ({ id }, depth) => {
        received.push({ id, depth });
    });
    workerPool.start();
    await workerPool.drain();

    expect(received).toEqual(entries.map(({ id }) => ({ id, depth: entries.length - id - 1 })));
    await expect(producer.produce({ id: 100 })).rejects.toThrow('Queue is closed');
});
