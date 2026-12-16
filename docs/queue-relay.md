# Queue relay design

## Data flow

1. `WebhookRelay.handle()` verifies the HMAC signature, timestamp and replay state.
2. A valid request becomes a `WebhookEvent` and is queued; the caller receives `202`.
3. An invalid signature receives `401` and is never enqueued.
4. `RelayWorker.processOnce()` claims one event, calls the destination and acknowledges it.
5. Failures are scheduled with exponential backoff and equal jitter.
6. After `maxAttempts` failures the event moves to the dead-letter queue (DLQ).
7. `reprocessDeadLetters()` re-queues DLQ entries with a fresh attempt count.

## Signature format

Default headers are `x-webhook-timestamp` (Unix seconds) and `x-webhook-signature`. The signed value is `${timestamp}.${body}` and the default signature is `sha256=<hex>`. Algorithm, header names, prefix and timestamp tolerance are configurable. HMAC comparison uses `timingSafeEqual`; malformed encodings are rejected before comparison.

## Replay protection

The verifier keeps a bounded `ReplayCache` keyed by `${timestamp}.${signature}`. Oldest entries are evicted when the configured maximum is reached. A downstream queue failure releases the replay key so the sender can retry the same signature.

## Queue structures

`RedisQueue` uses:

- `<prefix>:events` — event JSON by id.
- `<prefix>:ready` — ids ready for delivery.
- `<prefix>:processing` — ids claimed by a worker.
- `<prefix>:retry` — sorted set of ids by next attempt time.
- `<prefix>:dead` — dead-letter JSON by id.
- `<prefix>:dlq` — sorted set of dead-letter ids by dead-letter time.

`InMemoryQueue` implements the same contract in process. Both enforce a maximum entry count; enqueueing beyond it raises `queue_full` rather than silently dropping data.

## Delivery semantics

Delivery is at-least-once. A destination must be idempotent, for example by using the event id. The worker acknowledges only after the sender returns without throwing. A thrown value is converted to a short error message (200 characters maximum) before it is stored in the DLQ.

## Limits

- Default request body: 1,048,576 bytes.
- Default header value: 8,192 characters, at most 100 stored headers.
- Default replay cache: 10,000 entries.
- Default in-memory and Redis queue capacity: 10,000 events.
- Default timestamp tolerance: 300 seconds.
- Default maximum delivery attempts: 5.
- Default retry base delay: 1,000 ms; maximum delay: 60,000 ms.
