# Verify-first webhook relay with durable queue and reprocessable DLQ

Status: accepted (generated, pending human review)

## Context

Webhook senders retry briefly and then drop events, so a slow or failing destination can lose accepted data. The relay must reject forged or replayed requests, acknowledge valid requests quickly, retry deliveries safely and provide an operator path for events that exhaust retries.

## Decision

Implement a framework-agnostic handler that verifies a configurable HMAC over the timestamp and body before enqueueing. Store accepted events through a queue contract with an in-memory default and a Redis adapter. Deliver with exponential backoff and equal jitter, move events to a dead-letter queue after the configured maximum attempts, and expose reprocessing that re-queues entries with a fresh attempt count. Bound replay state, queue capacity and stored error text.

## Consequences

Delivery is at-least-once, so destinations must be idempotent by event id. Redis remains optional for tests and single-process use, while production deployments can use the Redis adapter. Invalid signatures never consume queue capacity. Operators can inspect and reprocess the DLQ without losing events, but they must monitor DLQ growth and capacity because the relay rejects new events when the configured maximum is reached.
