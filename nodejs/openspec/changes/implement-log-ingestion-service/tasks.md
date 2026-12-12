# Log Ingestion Service — Tasks

Implementation and automated test checklist for [spec.md](spec.md).

## Dependencies & config

- [] Add OpenTelemetry deps: `@opentelemetry/sdk-node`,
      `@opentelemetry/exporter-trace-otlp-http`, `@opentelemetry/api`
      (and context propagation as needed).
- [] Extend `src/config.ts`: env config with defaults + fail-fast
      validation (`PORT`, `API_KEYS` required, `RATE_LIMIT_CAPACITY`,
      `RATE_LIMIT_REFILL_PER_SECOND`, `WORKER_CONCURRENCY`,
      `PROCESSING_DELAY_MS`), OTEL env vars optional.
- [] Add code-config constants for retry tuning (small numbers:
      base delay, cap) in one config module.

## Auth & rate limiting

- [] Define `ApiKeyStore` interface (`has(key): Promise<boolean>`).
- [] Implement in-memory store populated from `API_KEYS`
      (comma-separated, trimmed, empties ignored, deduped); startup
      fails fast when no valid keys result.
- [] Auth middleware: case-insensitive `Bearer` scheme, trimmed token;
      any failure → uniform `401 {error:"unauthorized"}`.
- [] Token-bucket rate limiter, per API key, applied to
      `POST /logs/json` after auth; exhausted → `429` + `Retry-After`.

## Ingestion & validation

- [] `DeadLetterQueue` class (in-memory retained entries + reason,
      silent) with one instance per step: validation DLQ, processing DLQ.
- [] Entry validator/sanitizer per spec rules (ISO-8601-with-timezone
      timestamp, case-insensitive level enum, non-empty message, `meta`
      host/service filtering, extra fields dropped, level lowercased).
- [] `POST /logs/json` handler: `400` for malformed/non-array/empty,
      `413` for >100 entries (body-limit `413` stays express-driven but
      JSON-shaped). Validate the whole batch and enqueue all valid
      entries before returning `202 {accepted, rejected:[{index, reason}]}`
      without waiting for processing.

## Queue, worker & processing

- [] Unbounded in-memory FIFO queue; queue items carry the sanitized
      entry and the ingestion span context for use as the worker span's parent.
- [] Worker loop with concurrency limit (`WORKER_CONCURRENCY`):
      pickup → process → on success done; on throw retry with
      exponential backoff starting at 0 (cap + jitter, code-config),
      up to 3 retries / 4 attempts. Stop on success. After four failures,
      send the entry and last error to the processing DLQ exactly once.
- [] `LogProcessor` interface + default impl: sleep
      `PROCESSING_DELAY_MS`, write sanitized entry as one JSON line to
      STDOUT.
- [] Simulated-failure control: `PROCESSING_FAILURE_RATE` env (0–1,
      default 0, validated fail-fast); default processor fails that
      fraction of attempts (per-attempt roll after the delay, nothing
      written on failure, retries re-roll), exercising the retry →
      processing DLQ path.

## Observability

- [] `NodeSDK` setup: service name `log-ingestion-service`; OTLP HTTP
      exporter from env when endpoint set, otherwise disabled with one
      low-severity startup warning (service keeps running).
- [] Ingestion request span around `POST /logs/json` (root span per
      request). Store its context on each queued entry.
- [] At pickup, create one `process log entry` child span using the stored
      ingestion context as parent. Set `log.level`, `log.service` if present
      and `queue.depth` after dequeue. Initialize `worker.retry_count` to 0
      and increment it before each retry. Record every failed attempt
      as an exception on this span.
      End it with `UNSET` on success or `ERROR` after retries are exhausted
      and the entry reaches the processing DLQ.

## App wiring

- [] Replace `GET /` with `GET /health` → `{status:"ok"}`.
- [] JSON error envelope middleware: express errors (malformed JSON,
      body too large) and unknown routes → `{error}` with correct status.
- [] Wire worker start in `src/index.ts`; graceful shutdown on
      SIGINT/SIGTERM (stop intake, drain queued and active work including
      scheduled retries, flush telemetry, exit within the ~5s timeout).

## Automated tests (Vitest)

- [ ] Check that missing, malformed and unknown credentials return the
      same `401` response and consume no quota.
- [ ] Use a controlled clock to verify per-key isolation, `429`,
      `Retry-After` and token refill.
- [ ] Verify malformed, non-array, empty and oversized requests return
      the specified JSON errors and enqueue nothing.
- [ ] Verify mixed and all-invalid batches return accurate `accepted`
      counts, rejection indexes and reasons. Check that only sanitized
      valid entries reach the queue and invalid entries reach the validation DLQ.
- [ ] Observe enqueue and response order with the worker paused. All
      accepted entries must be queued before `202` and the response must
      complete while processing is still paused.
- [ ] Hold processor calls open to verify FIFO pickup, concurrent work up
      to the configured limit and no additional pickup until a slot frees.
- [ ] Verify the default processor waits for the configured delay and
      writes one sanitized JSON line on success and nothing on failure.
- [ ] Force two failures followed by success. Verify three attempts,
      one output line, no further retries and an empty processing DLQ.
- [ ] Force four failures. Verify no fifth attempt, no output and exactly
      one processing DLQ record containing the last error.
- [ ] Capture spans locally for two batches processed after their request
      spans end. Verify one child per accepted entry, matching trace and
      parent IDs for the correct request, and no spans for rejected entries.
- [ ] Check level, optional service, queue depth after dequeue, and the
      retry counts, exception counts and statuses in the spec's outcome table.
- [ ] Verify shutdown drains queued work, active attempts and scheduled
      retries before flushing telemetry. Check the timeout bounds shutdown
      when processing stalls.
