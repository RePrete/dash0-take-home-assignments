import { loadConfig } from './config';
import { startTracing } from './observability/tracing';
import { createService } from './service';
import { shutdown } from './shutdown';

const config = loadConfig();
const sdk = startTracing(config.OTEL_EXPORTER_OTLP_ENDPOINT);
const { app } = createService(config);
export const server = app.listen(config.PORT);

// The process manager and Makefile can both signal the same server.
let stopping = false;
function stop() {
    if (stopping) return;
    stopping = true;
    // Worker delays and retries would otherwise keep the process alive.
    shutdown(server, () => sdk.shutdown()).then(() => process.exit(0), error => {
        console.error('Shutdown failed', error);
        process.exit(1);
    });
}

process.on('SIGINT', stop);
process.on('SIGTERM', stop);
