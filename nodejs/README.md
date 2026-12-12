# Log ingestion service

## Implementation

The service authenticates HTTP requests with API keys and limits requests per key.
It queues valid logs in memory and reports rejected entries by index and reason.

The consumer processes logs concurrently, simulates a configurable delay and writes successful
entries to stdout. Failed attempts get up to three retries with backoff and jitter.
Separate dead-letter queues (DLQs) discard invalid entries and logs that exhaust retries.

OpenTelemetry traces link each request to its processing and retry attempts in
Dash0. (Example adding flacky processing)

![Dash0 trace showing log processing and retry attempts](docs/assets/traces.png)

## Tests

Run `npm test` from the Node.js project directory. The validation suite documents
the input rules. The end-to-end suite sends HTTP requests to a local server on
an available port and checks processing, retries, tracing and shutdown.

The suite reads `.env.e2e` directly and captures traces in memory. The API keys
in that file are test fixtures. No local `.env` or Dash0 credentials are needed.

## Further improvements

- **Backpressure** — HTTP handler produce independently from queue capacity, in a prod environment a pressure-relieve system like backpressure or load shedding would be required.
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
