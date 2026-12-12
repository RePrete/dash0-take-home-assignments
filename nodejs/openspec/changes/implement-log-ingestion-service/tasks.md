# Log Ingestion Service — Tasks

Implementation checklist for `spec.md` (same folder). Testing is deferred
entirely (see spec, Out of Scope) — no test tasks here yet.

## Dependencies & config

- [x] Add OpenTelemetry deps: `@opentelemetry/sdk-node`,
      `@opentelemetry/exporter-trace-otlp-http`, `@opentelemetry/api`
      (and context propagation as needed).
- [x] Extend `src/config.ts`: env config with defaults + fail-fast
      validation (`PORT`, `API_KEYS` required, `RATE_LIMIT_CAPACITY`,
      `RATE_LIMIT_REFILL_PER_SECOND`, `WORKER_CONCURRENCY`,
      `PROCESSING_DELAY_MS`), OTEL env vars optional.
- [x] Add code-config constants for retry tuning (small numbers:
      base delay, cap) in one config module.

## Auth & rate limiting

- [x] Define `ApiKeyStore` interface (`has(key): Promise<boolean>`).
- [x] Implement in-memory store populated from `API_KEYS`
      (comma-separated, trimmed, empties ignored, deduped); startup
      fails fast when no valid keys result.
- [x] Auth middleware: case-insensitive `Bearer` scheme, trimmed token;
      any failure → uniform `401 {error:"unauthorized"}`.
- [x] Token-bucket rate limiter, per API key, applied to
      `POST /logs/json` after auth; exhausted → `429` + `Retry-After`.

## Ingestion & validation

- [x] `DeadLetterQueue` class (in-memory retained entries + reason,
      silent) with one instance per step: validation DLQ, processing DLQ.
- [x] Entry validator/sanitizer per spec rules (ISO-8601-with-timezone
      timestamp, case-insensitive level enum, non-empty message, `meta`
      host/service filtering, extra fields dropped, level lowercased).
- [x] `POST /logs/json` handler: `400` for malformed/non-array/empty,
      `413` for >100 entries (body-limit `413` stays express-driven but
      JSON-shaped), sync validation, valid entries enqueued,
      `202 {accepted, rejected:[{index, reason}]}`.

## Queue, worker & processing

- [x] Unbounded in-memory FIFO queue; queue items carry the sanitized
      entry plus the ingestion trace context (for the worker span link).
- [x] Worker loop with concurrency limit (`WORKER_CONCURRENCY`):
      pickup → process → on success done; on throw retry with
      exponential backoff starting at 0 (cap + jitter, code-config),
      up to 3 retries / 4 attempts, then processing DLQ.
- [x] `LogProcessor` interface + default impl: sleep
      `PROCESSING_DELAY_MS`, write sanitized entry as one JSON line to
      STDOUT.
- [x] Simulated-failure control: `PROCESSING_FAILURE_RATE` env (0–1,
      default 0, validated fail-fast); default processor fails that
      fraction of attempts (per-attempt roll after the delay, nothing
      written on failure, retries re-roll), exercising the retry →
      processing DLQ path.

## Observability

- [x] `NodeSDK` setup: service name `log-ingestion-service`; OTLP HTTP
      exporter from env when endpoint set, otherwise disabled with one
      low-severity startup warning (service keeps running).
- [x] Ingestion request span around `POST /logs/json` (root span per
      request); store its context on each queued entry for linking.
- [x] Per-entry worker span (behind tracing seam): `process log entry`
      root span — its own trace per entry, not a child of the ingestion
      span and no queue-pickup parent span — linked to the ingestion
      span; set `log.level`, `log.service` (if present),
      `queue.depth` (at pickup), `worker.retry_count`; record exception
      + error status per failed attempt on the one span (all attempts);
      end on success/DLQ.

## App wiring

- [x] Replace `GET /` with `GET /health` → `{status:"ok"}`.
- [x] JSON error envelope middleware: express errors (malformed JSON,
      body too large) and unknown routes → `{error}` with correct status.
- [x] Wire worker start in `src/index.ts`; graceful shutdown on
      SIGINT/SIGTERM (stop intake, drain queue, flush telemetry, exit;
      force-exit timeout ~5s).
