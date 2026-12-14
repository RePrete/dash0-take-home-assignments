# Log ingestion service

[![Tests](https://github.com/RePrete/dash0-take-home-assignments/actions/workflows/test.yml/badge.svg?branch=main)](https://github.com/RePrete/dash0-take-home-assignments/actions/workflows/test.yml)

## Quick start

You’ll need Node.js 22 and pnpm. Run these commands from the repository root.
Skip the copy step if you already have a `.env` file.

```sh
pnpm install
cp .env.example .env
pnpm start
```

Open a second terminal and send a batch with the example API key.
If you changed `API_KEYS` in `.env`, replace `change-me` with one of your keys.

```sh
curl -i http://localhost:3003/logs/json \
  -H 'Authorization: Bearer change-me' \
  -H 'Content-Type: application/json' \
  -d '[{"timestamp":"2024-11-01T12:00:00Z","level":"info","message":"hello","meta":{"service":"demo"}}]'
```

The service returns HTTP `202` with `{"accepted":1,"rejected":[]}`. A worker
prints the entry in the server terminal. To send five batches of ten entries
each, run `make send-logs n=5 batch=10`. This uses the first key in `.env`.

Send a JSON array of 1 to 100 entries. The request body can be up to 100 KiB.
If a batch contains both valid and invalid entries, the service queues the
valid ones. The response lists each rejected entry’s zero-based index and
the reason for rejection. If all entries are invalid, the service returns
HTTP `422` with the same response format.

### Configure Dash0 tracing

Uncomment `OTEL_EXPORTER_OTLP_ENDPOINT` and `OTEL_EXPORTER_OTLP_HEADERS` in
`.env`. Use your Dash0 OTLP HTTP base URL without `/v1/traces`. Set the bearer
token and dataset in the headers. Restart the service, send a batch, and
look for `log-ingestion-service` in Dash0. Leave the endpoint unset to
disable trace export.

## Implementation

The service checks the API key on each HTTP request and applies a separate
rate limit to each key. The HTTP handler calls `produce()` to add entries to
a Node.js stream in object mode. Workers call `consume()` and share a single
async iterator over the stream, so only one worker picks up each entry.
To keep the exercise self-contained, I used **an unbounded, in-memory queue**.
HTTP `202` means the service has queued the accepted entries. If logs keep
arriving faster than workers can process them, the service can run out of memory.

On SIGINT or SIGTERM, the service stops accepting new connections and waits
for active HTTP requests to finish adding entries to the queue. Workers then
finish all pending work before the service flushes telemetry. If shutdown
takes longer than five seconds, the process exits and may lose unfinished work.

Workers process entries in parallel, simulate a configurable delay, and write
successful entries to stdout. If processing fails, the worker retries up to
three times with backoff and jitter. Invalid entries and entries that fail
all retries go to separate dead-letter queues (DLQs). Both discard their contents.

OpenTelemetry traces show how workers process each entry in an HTTP request.
The Dash0 trace below shows retries after simulated failures.

![Dash0 trace showing log processing and retry attempts](docs/assets/traces.png)

## Tests

Run `pnpm test` from the repository root. The validation tests show which
inputs the service accepts. The end-to-end tests start a local server on an
available port and send HTTP requests to check processing, retries, tracing,
and shutdown.

The end-to-end tests read their settings and test API keys from `.env.e2e`
and capture traces in memory. You don’t need a local `.env` file or Dash0 credentials.

## Further improvements

- **Backpressure** — Limit the queue size. If there’s too little room for a whole batch, reject it before adding any entries.
- **Scaling**
  - Move logs to a shared, durable queue.
  - Each instance currently keeps an in-memory token bucket per API key. To enforce a single limit across replicas, inject a client for a shared rate limiter in `src/service.ts`. The client must implement `RateLimiter` and check and consume quota in one atomic `tryConsume` call.
- Read entries from the queue in batches and process them in parallel.
- **Observability**
  - Track request rate, error rate, and request duration.
  - Monitor queue depth, the age of the oldest queued entry, and worker utilization.
  - Measure end-to-end latency, retry rate, and the number of entries in each DLQ.
  - Monitor Node.js memory usage and event loop lag.


### Trace relationships
The [assignment](assignment.md#observability) requires a child span for each entry.
> Create a child span for each log entry when it is picked up and processed by the worker.

I usually use span links to connect producers and consumers, following
[OpenTelemetry’s default recommendation](https://opentelemetry.io/docs/specs/semconv/messaging/messaging-spans/#consumer-spans).
For this assignment, I made the HTTP request span the parent of each entry’s
processing span.
