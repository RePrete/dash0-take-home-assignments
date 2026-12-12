# Log Ingestion Service — Spec

## Overview

A log ingestion service (Express + TypeScript). Clients `POST` batches of
structured log entries over HTTP. The service authenticates the client,
rate-limits per API key, validates entries synchronously, queues valid
entries in memory, and a background worker processes them concurrently,
logging each to STDOUT. Processing is instrumented with OpenTelemetry
exported to Dash0 (or any OTLP backend) via environment configuration.

This spec is the consolidated set of decisions for the take-home
implementation. `tasks.md` (same folder) is the implementation checklist.

## Project Structure

Code is organized by pipeline stage, roughly one file per concern:

```
src/
├── index.ts                  # entrypoint: wiring + graceful shutdown
├── app.ts                    # express assembly: routes, middleware
├── config.ts                 # env config + retryConfig
├── errors.ts                 # ApiError + JSON error envelope
│
├── auth/
│   ├── apiKeyStore.ts        # ApiKeyStore interface + in-memory impl
│   └── authMiddleware.ts     # Bearer auth → 401
│
├── rateLimit/
│   └── tokenBucketRateLimiter.ts   # bucket class + middleware factory
│
├── logs/
│   ├── types.ts              # SanitizedLogEntry
│   ├── deadLetterQueue.ts    # DLQ class, one instance per step
│   ├── validation.ts         # entry validator/sanitizer
│   ├── handler.ts            # POST /logs/json
│   ├── queue.ts              # unbounded FIFO
│   ├── processor.ts          # LogProcessor interface + STDOUT impl
│   └── worker.ts             # worker loop, concurrency, retries
│
└── observability/
    └── tracing.ts            # NodeSDK setup + ingestion/worker span helpers
```

Guidelines:

- Modules depend on interfaces and `config`, not on concrete
  implementations; `src/index.ts` composes the concrete store, DLQs,
  queue, limiter, and worker and passes them into `createApp(deps)`.
- Seams stay isolated: `ApiKeyStore` / `LogProcessor` interfaces next to
  their impls, DLQs as injected instances, span creation only in
  `observability/tracing.ts` (behind the worker seam).
- Files are created as their section is implemented — no empty scaffold.

## Pipeline

```
POST /logs/json            Authorization: Bearer <api-key>
  |
  v
[auth]                     ApiKeyStore interface; env-backed impl
  | 401 {error}
  v
[rate limit]               token bucket per API key (after auth)
  | 429 {error} + Retry-After
  v
[validate + sanitize]      synchronous, per entry
  |-- invalid ------------> validation DLQ (silent, retained in memory)
  v
[enqueue valid entries]    store the ingestion span context with each sanitized entry
  |-- batch handled ------> 202 {accepted, rejected:[{index, reason}]}
  v
[processing queue]         unbounded, in-memory, FIFO pickup
  v
[worker]                   concurrency-limited, injectable processor
  |-- success ------------> STDOUT (sanitized entry as one JSON line)
  |-- fails --------------> retry (exp. backoff, cap + jitter), max 3 retries
  v  retries exhausted
                          processing DLQ (silent, retained in memory)
```

## Configuration

Env-driven, with defaults. Invalid values (non-positive numbers where a
positive number is required, unparseable integers) fail fast at startup
with a clear error. Retry tuning is code-configurable only (see
Log Processing) — small numbers, easily adjusted in one config module.

| Env var | Default | Notes |
| --- | --- | --- |
| `PORT` | `3003` | existing behaviour |
| `API_KEYS` | — (required) | comma-separated; see Authentication |
| `RATE_LIMIT_CAPACITY` | `10` | token bucket capacity per API key |
| `RATE_LIMIT_REFILL_PER_SECOND` | `10` | token refill rate per API key |
| `WORKER_CONCURRENCY` | `5` | max entries processed at once |
| `PROCESSING_DELAY_MS` | `100` | simulated per-entry processing delay |
| `PROCESSING_FAILURE_RATE` | `0` | fraction (0–1) of processing attempts that fail |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | — (optional) | see Observability |
| `OTEL_EXPORTER_OTLP_HEADERS` | — (optional) | e.g. `Authorization=Bearer <dash0-key>` |

## Authentication

- Clients authenticate with `Authorization: Bearer <api-key>`.
- Invalid means: header missing, malformed scheme, or unknown key. All
  invalid cases return the same `401 {"error":"unauthorized"}` — no oracle
  about which check failed. Scheme matching is case-insensitive; the token
  is trimmed.
- Keys are abstracted behind an interface so a persistent store can replace
  the current implementation later without touching middleware:

  ```ts
  interface ApiKeyStore {
    has(apiKey: string): Promise<boolean>;
  }
  ```

- The current impl is in-memory, populated from `API_KEYS`:
  comma-separated, entries trimmed, empties ignored, duplicates deduped.
- **No default key.** If `API_KEYS` is unset or yields no keys, startup
  fails fast.

## Rate Limiting

- Per API key (not per customer), applied to `POST /logs/json`.
- Evaluated **after** authentication — mandatory, since limiting is keyed
  by API key; unauthenticated requests get `401` and never consume quota.
- Algorithm: token bucket per key, capacity `RATE_LIMIT_CAPACITY` (10),
  continuous refill `RATE_LIMIT_REFILL_PER_SECOND` (10/s). Each request
  consumes one token.
- Exhausted bucket → `429 {"error":"..."}` with a `Retry-After` header
  (seconds until the next token is available, minimum 1).
- State is in-memory, keyed by API key.

## Log Ingestion Endpoint

### `POST /logs/json`

- Body: JSON array of log entry objects (see Example payload in the
  assignment README).
- Whole-request errors (envelope `{error}`, see Error Responses):
  - malformed JSON, non-array body, or empty array → `400`
  - more than 100 entries → `413`
  - body larger than 100kb (express JSON limit) → `413` as JSON, not
    express's default HTML error
- Validation is synchronous and per entry (partial accept): valid entries
  are queued; invalid entries go to the validation DLQ with a reason.
  One bad entry never blocks the rest of the batch.
- Return `202` only after validating the entire batch and enqueueing all
  valid entries. `accepted` counts entries enqueued. The handler never
  waits for processing or retries, and their outcome cannot change the
  response.

  ```json
  { "accepted": 9, "rejected": [{ "index": 3, "reason": "message is required" }] }
  ```

  An all-invalid (but well-formed) batch is still `202` with
  `accepted: 0` and every entry listed in `rejected`.

### Entry validation and sanitization

An entry is a plain object. Entries failing any rule are rejected to the
validation DLQ with that single reason; entries passing are sanitized —
only the fields below survive. Extra fields (top-level or inside `meta`)
are ignored and removed: they never enter the queue and never appear on
STDOUT.

| Field | Rule | Sanitized form |
| --- | --- | --- |
| `timestamp` | required; ISO-8601 datetime **with timezone** (`Z` or `±hh:mm`), parseable | as provided |
| `level` | required; case-insensitive one of `debug`, `info`, `warn`, `error`, `fatal` | normalized to lowercase (common casing) |
| `message` | required; non-empty string | as provided |
| `meta` | optional; if present must be an object (not array/null) | see below |
| `meta.host` | optional; kept only if a non-empty string | omitted otherwise |
| `meta.service` | optional; kept only if a non-empty string | omitted otherwise (no rejection) |

If `meta` ends up with no surviving fields, `meta` is omitted entirely.
Sanitized entry shape:

```json
{
  "timestamp": "2024-11-01T12:00:00Z",
  "level": "error",
  "message": "Disk usage above 90%",
  "meta": { "host": "prod-server-1", "service": "disk-monitor" }
}
```

### Validation DLQ

Invalid entries (original entry + rejection reason) are pushed to a
dedicated validation DLQ class. The DLQ is **silent**: nothing is written
to STDOUT and there is no endpoint to read it. Entries are retained in an
in-memory array inside the DLQ instance (inspectable in-process), one DLQ
instance per pipeline step.

## Log Processing

### Queue

- The **unbounded** in-memory queue provides FIFO pickup. Concurrent
  processing may complete entries out of order.

### Scaling trade-offs

The rate limiter counts requests. At the default steady rate of 10
requests per second, one key can submit 1,000 entries per second in
batches of 100 that fit the body limit. Five worker slots with a 100 ms
delay can process about 50 entries per second before overhead or retries.
At that load the backlog grows by roughly 950 entries per second.

The service continues accepting requests within the per-key limits even
when the queue grows. Both DLQs also retain entries indefinitely. Sustained
overload or repeated failures can exhaust memory. A crash or forced shutdown
loses outstanding work and DLQ contents. A `202` confirms in-memory
acceptance only.

For production, bound queue capacity and DLQ retention, reject excess
work with `503` before accepting it, and use a durable shared queue to
scale workers independently. Multiple API instances would also need
shared rate-limit state to enforce a global per-key quota.

### Worker and processor

- A background worker drains the queue with a configurable concurrency
  limit (`WORKER_CONCURRENCY`, default 5): at most that many entries are
  being processed at any moment.
- Processing is an injectable processor:

  ```ts
  interface LogProcessor {
    process(entry: SanitizedLogEntry): Promise<void>;
  }
  ```

  The default processor simulates work (`PROCESSING_DELAY_MS`, default
  100ms) and then writes the sanitized entry to STDOUT as one JSON line,
  unchanged (level already normalized; no extra fields; no wrapper).
  It also applies the simulated-failure control (`PROCESSING_FAILURE_RATE`,
  default 0): each attempt independently fails with that probability
  (0–1, rolled after the simulated delay and before writing; a failed
  attempt writes nothing). Retries re-roll, so rate 0 never fails and
  rate 1 always fails (entry ends in the processing DLQ).
- Processing failure happens **only** when the injected processor throws
  (including the default processor's simulated-failure roll above).
  There is no payload/`meta`-driven failure trigger.

### Retries

- A failing entry is retried up to **3 times** (4 attempts total).
  Stop on the first success. A recovered entry produces one STDOUT line
  and never enters the processing DLQ.
- Backoff between attempts: exponential, **starting from 0**, with a cap
  and jitter. Delay before retry *n* (1-indexed) targets
  `min(cap, base * 2^(n-2))` for *n* ≥ 2 and `0` for *n* = 1, randomized
  by jitter. Concrete numbers are small constants in the code config
  (suggested starting point: base 100ms, cap 1000ms) — easily tuned in
  code without env vars. (Implementation may use a small existing retry
  helper or a hand-rolled delay; the observable behaviour above is what
  is pinned.)
- After the 4th failed attempt, write the sanitized entry and last error
  reason to the **processing DLQ** exactly once. This separate in-memory
  DLQ is silent. The entry produces no STDOUT output.

## Observability

- Instrumented with the OpenTelemetry Node.js SDK
  (`@opentelemetry/sdk-node`, plus the OTLP HTTP trace exporter and API).
  Service name: `log-ingestion-service`.
- Exporter is env-driven (any OTLP backend; Dash0 is the intended one):
  endpoint from `OTEL_EXPORTER_OTLP_ENDPOINT`, auth header via
  `OTEL_EXPORTER_OTLP_HEADERS` (e.g. `Authorization=Bearer <dash0-key>`).
  No endpoint configured → exporter disabled, one low-severity startup
  warning, service keeps running normally.
- One ingestion span per `POST /logs/json` request (root span named
  `POST /logs/json`), wrapping validation and enqueue. Its trace
  context is captured once per request and stored on each queued entry.
- At pickup, the worker creates one `process log entry` span per accepted
  entry. Use the stored context as its explicit parent, even if the
  ingestion span has ended. All entries from one request share its trace
  ID and have its ingestion span ID as their parent span ID.
  - Keep the child span open across all attempts and backoff delays.
    Record one exception event for each failed attempt. Leave the status
    `UNSET` on success, including recovery. Set `ERROR` only when all four
    attempts fail. End the span after success or transfer to the processing DLQ.
  - Attributes:
    - `log.level` — normalized level
    - `log.service` — `meta.service`, only when present
    - `queue.depth` — queue depth at pickup (after dequeue)
    - `worker.retry_count` — attempt number minus one, updated at the start
      of each attempt

| Processing outcome | Final `worker.retry_count` | Exception events | Final status |
| --- | ---: | ---: | --- |
| First attempt succeeds | 0 | 0 | `UNSET` |
| Third attempt succeeds | 2 | 2 | `UNSET` |
| All four attempts fail | 3 | 4 | `ERROR` |

## Health and Shutdown

- `GET /health` → `200 {"status":"ok"}`. Unauthenticated, not rate-limited.
  This **replaces** the skeleton's `GET /` ("Hello World"); `GET /` then
  falls through to the JSON `404`.
- Graceful shutdown on `SIGINT`/`SIGTERM`: stop accepting new requests,
  finish queued entries, active attempts and scheduled retries, flush
  telemetry, then exit. A force-exit timeout (e.g. 5s) bounds the drain
  so shutdown cannot hang forever.

## Error Responses

Uniform flat envelope for every error HTTP responses (including
express-generated ones for malformed JSON, oversized bodies, and unknown
routes — never express's default HTML):

```json
{ "error": "<message>" }
```

| Status | When |
| --- | --- |
| `400` | malformed JSON; body not an array; empty array |
| `401` | missing/malformed/unknown API key |
| `404` | unknown route (incl. former `GET /`) |
| `413` | more than 100 entries; body over the 100kb JSON limit |
| `429` | per-key rate limit exhausted (with `Retry-After`) |

## Automated tests

Use Vitest to cover the HTTP contract, worker behavior, tracing and
shutdown. Use controlled clocks and deterministic processor outcomes
for rate limits, delays and retries. Capture spans in memory so tests
run locally without credentials. The checklist in `tasks.md` defines
the acceptance cases.

## Out of Scope

- Persistence of keys, entries, or DLQs (in-memory only).
- Bounded queue / backpressure rejection, DLQ retrieval or replay
  endpoints, DLQ output to STDOUT.
- A real queue/broker, multi-instance scaling.
- Per-customer (vs per-key) rate limiting.
- Payload-triggered processing failures.
