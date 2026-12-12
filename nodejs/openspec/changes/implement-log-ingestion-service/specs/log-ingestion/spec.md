# Log ingestion

## Purpose

Clients submit structured log batches and receive per-entry acceptance results while the service processes and traces accepted logs asynchronously.

## ADDED Requirements

### Requirement: Configuration and credentials

The service SHALL validate configuration before listening and require a configured Bearer API key for `POST /logs/json`.

#### Scenario: No usable keys
- **WHEN** trimming and deduplicating the comma-separated keys leaves no non-empty key
- **THEN** startup fails with a configuration error

#### Scenario: Invalid credentials
- **WHEN** a request has a missing, malformed or unknown credential
- **THEN** the service returns `401 {"error":"unauthorized"}` without consuming quota

#### Scenario: Valid credentials
- **WHEN** the scheme matches Bearer case-insensitively and the trimmed key is valid
- **THEN** the request proceeds to rate limiting

### Requirement: Per-key rate limiting

Each authenticated request SHALL cost one token from the key's continuously refilled bucket.

#### Scenario: Exhausted quota
- **WHEN** fewer than one token remains
- **THEN** the service returns a JSON 429 error with the wait rounded up to at least one second in `Retry-After`
- **AND** other keys retain their quotas

### Requirement: Batch acceptance

The service SHALL accept non-empty JSON arrays of up to 100 entries within 100 KiB, validate each entry independently, and queue valid entries before responding.

#### Scenario: Invalid request
- **WHEN** the body contains malformed JSON, a non-array value or an empty array
- **THEN** the service returns a JSON 400 error and queues nothing

#### Scenario: Oversized request
- **WHEN** either size limit is exceeded
- **THEN** the service returns a JSON 413 error and queues nothing

#### Scenario: Partial or zero acceptance
- **WHEN** a well-formed batch contains invalid entries
- **THEN** the service passes each original invalid entry and its first rejection reason to the validation DLQ for immediate discard
- **AND** returns 202 with the accepted count and rejected indexes and reasons without waiting for processing

#### Scenario: Sanitized output
- **WHEN** an entry has a timezone-qualified ISO-8601 timestamp, a supported level, a non-empty message and optional object metadata
- **THEN** the queued entry preserves the timestamp and message, lowercases the level, and keeps arbitrary JSON fields under `meta`, including nested objects and arrays
- **AND** it keeps `meta.host` and `meta.service` only when they are non-empty strings, omits `meta` if empty after sanitization, and strips extra top-level fields

### Requirement: Concurrent processing and retries

The service SHALL pick up in-memory entries in FIFO order up to the configured concurrency and retry failures up to three times, first immediately and then with capped exponential backoff and jitter.

#### Scenario: Successful processing
- **WHEN** an attempt succeeds after the configured delay
- **THEN** the service writes the sanitized entry as one JSON line to standard output and stops retrying

#### Scenario: Exhausted retries
- **WHEN** all four attempts fail
- **THEN** the service passes the entry and last error once to a separate processing dead-letter queue for immediate discard without writing the entry to standard output

### Requirement: Trace continuity

Each ingestion request SHALL have a root span and each accepted entry SHALL have one child span covering processing and all retries.

#### Scenario: Ingestion response
- **WHEN** the service sends a response to an ingestion request
- **THEN** the root span records the HTTP method, route and response status code, and sets its status to error for 5xx responses
- **AND** the span records the accepted and rejected counts for a validated batch

#### Scenario: Delayed pickup
- **WHEN** processing starts after the request ends
- **THEN** the child retains the original trace and parent IDs and records level, optional service, depth after pickup, retry count and an exception for each failure
- **AND** its status remains unset on success and becomes error only after all attempts fail

#### Scenario: No exporter endpoint
- **WHEN** no OTLP endpoint is configured
- **THEN** the service starts with one warning and disables trace export

### Requirement: Health and shutdown

The service SHALL expose public health status and drain work on SIGINT or SIGTERM within a five-second shutdown deadline.

#### Scenario: Health check
- **WHEN** a client requests `GET /health`
- **THEN** the service returns `200 {"status":"ok"}` without authentication or rate limiting

#### Scenario: Shutdown during processing
- **WHEN** the service receives a shutdown signal
- **THEN** it stops intake, drains active work, queued entries and scheduled retries, and flushes telemetry before exiting
- **AND** it forces exit if the deadline expires
