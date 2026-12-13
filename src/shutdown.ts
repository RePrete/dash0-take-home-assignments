import type { Server } from 'node:http';
import type { Workers } from './logs/messaging';

export async function shutdown(
    server: Server,
    workerPool: Workers,
    flush: () => Promise<void>,
): Promise<void> {
    const timeout = setTimeout(() => process.exit(1), 5000);
    try {
        // Requests already reading a body can still publish entries.
        await new Promise<void>(resolve => server.close(() => resolve()));
        await workerPool.drain();
        await flush();
    } finally {
        clearTimeout(timeout);
    }
}
