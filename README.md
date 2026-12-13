# Log ingestion service

[![Tests](https://github.com/RePrete/dash0-take-home-assignments/actions/workflows/test.yml/badge.svg?branch=main)](https://github.com/RePrete/dash0-take-home-assignments/actions/workflows/test.yml)

## Quick start

Run these commands from the repository root with Node.js 22 and pnpm.
If you already have a `.env` file, skip the copy step.

```sh
pnpm install
cp .env.example .env
pnpm start
```

In another terminal, send a batch using the example API key. If you changed
`API_KEYS` in `.env`, substitute one of your comma-separated keys.

```sh
curl -i http://localhost:3003/logs/json \
  -H 'Authorization: Bearer change-me' \
  -H 'Content-Type: application/json' \
  -d '[{"timestamp":"2024-11-01T12:00:00Z","level":"info","message":"hello","meta":{"service":"demo"}}]'
```

Expect HTTP `202` with `{"accepted":1,"rejected":[]}`. The worker prints the
entry to the server terminal asynchronously. To send five batches of ten
entries using the first key in `.env`, run `make send-logs n=5 batch=10`.

Send a non-empty array of up to 100 entries within the 100 KiB JSON body
limit. For mixed batches, the service queues valid entries and lists rejected
entries by zero-based index and reason in the same response. If every entry
is invalid, the service returns HTTP `422` with the same response format.

### Configure Dash0 tracing

Uncomment `OTEL_EXPORTER_OTLP_ENDPOINT` and `OTEL_EXPORTER_OTLP_HEADERS` in
`.env`. Set the endpoint to your Dash0 OTLP HTTP base URL without `/v1/traces`,
replace the bearer token and select your dataset. Restart the service and send
a batch. Look for `log-ingestion-service` in Dash0. Leaving the endpoint unset
disables trace export.

## Implementation

The service authenticates HTTP requests with API keys and limits requests per key.
The HTTP handler calls `produce()` to enqueue entries in a Node.js object-mode
stream. Workers call `consume()` to share a single async iterator over the
stream, so each entry goes to one worker.
The queue is **intentionally unbounded and in memory only** to keep this
exercise self-contained. HTTP `202` acknowledges admission to the queue.
Sustained traffic above worker throughput can exhaust memory.

On SIGINT or SIGTERM, the service stops accepting connections, waits for
in-flight HTTP requests to finish publishing, drains active and queued work,
then flushes telemetry. If shutdown exceeds five seconds, the process exits
and any remaining work can be lost.

The worker pool processes logs concurrently, simulates a configurable delay and writes successful
entries to stdout. Failed attempts get up to three retries with backoff and jitter.
Separate dead-letter queues (DLQs) discard invalid entries and logs that exhaust retries.

OpenTelemetry traces link each request to its processing and retry attempts in
Dash0. (Example with simulated processing failures)

![Dash0 trace showing log processing and retry attempts](docs/assets/traces.png)

## Tests

Run `pnpm test` from the repository root. The validation suite documents
the input rules. The end-to-end suite sends HTTP requests to a local server on
an available port and checks processing, retries, tracing and shutdown.

The suite reads `.env.e2e` directly and captures traces in memory. The API keys
in that file are test fixtures. No local `.env` or Dash0 credentials are needed.

## Further improvements

- **Backpressure** — In production, bound queue capacity and reject excess batches before enqueueing any of their entries.
- **Scaling**
  - Send logs to a real queue.
  - The take-home uses an in-memory token bucket per API key. Across replicas, inject a shared service client implementing `RateLimiter` in `src/service.ts`. Its `tryConsume` call must check and consume quota atomically.
- Queue batch read on top of parallel processing.
- **Observability**
  - RED metrics.
  - Monitor queue depth, the age of the oldest queued log and worker utilization.
  - E2E latency, retry rate and DLQ depth.
  - Much more related to general nodejs deployment.


### Traces notes
The [assignment](assignment.md#observability) says:
> Create a child span for each log entry when it is picked up and processed by the worker.

I usually prefer using span links to connect producers and consumers, as [OpenTelemetry recommends by default](https://opentelemetry.io/docs/specs/semconv/messaging/messaging-spans/#consumer-spans).
Here, I made each processing span a child of the HTTP request span to meet the assignment requirement.
