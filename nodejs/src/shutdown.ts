import type { Consumer } from './logs/messaging';
import type { Server } from 'node:http';

export async function shutdown(
    server: Server,
    consumer: Pick<Consumer<unknown>, 'drain'>,
    flush: () => Promise<void>,
): Promise<void> {
    const timeout = setTimeout(() => process.exit(1), 5000);
    try {
        // Requests already reading a body can still publish entries.
        await new Promise<void>(resolve => server.close(() => resolve()));
        await consumer.drain();
        await flush();
    } finally {
        clearTimeout(timeout);
    }
}
