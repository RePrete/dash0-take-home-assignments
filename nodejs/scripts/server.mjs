import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { realpathSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';

// Linux abstract sockets disappear when the process exits, including after SIGKILL.
const projectId = createHash('sha256').update(realpathSync('.')).digest('hex');
const controlPath = process.platform === 'linux'
    ? `\0log-ingestion-${process.getuid()}-${projectId}`
    : '.server.sock';

async function start() {
    const control = createServer(socket => {
        socket.unref();
        // Wait for the service to install its shutdown handler.
        void ready.then(() => {
            control.close();
            process.kill(process.pid, 'SIGTERM');
        }, () => socket.destroy());
    });

    const ready = (async () => {
        await once(control.listen(controlPath), 'listening');
        control.unref();
        process.once('exit', () => control.close());
        const { server } = await import('../src/index.ts');
        if (!server.listening) await once(server, 'listening');
        return server;
    })();

    const server = await ready;
    console.error(`Server listening on port ${server.address().port}. Press Ctrl+C to stop.`);
}

async function stop() {
    const socket = createConnection(controlPath);
    socket.resume();
    try {
        await once(socket, 'close');
    } catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'ECONNREFUSED') throw error;
    }
}

if (process.argv[2] === 'start') await start();
if (process.argv[2] === 'stop') await stop();
