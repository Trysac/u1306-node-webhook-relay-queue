# Architecture

## Overview

`@trysac/node-webhook-relay-queue` is a framework-agnostic webhook receiver, queue and delivery worker. It separates verification, storage, delivery and dead-letter reprocessing so each can be tested with deterministic clocks, randomness and in-memory adapters.

## Modules

- `src/hmac.ts` — HMAC verification, signature helper, header normalization and bounded replay cache.
- `src/queue.ts` — queue contract, in-memory adapter and dead-letter reprocessing command.
- `src/redis.ts` — Redis adapter with ready, processing, retry and dead-letter structures.
- `src/worker.ts` — delivery loop step, backoff and DLQ transition.
- `src/relay.ts` — HTTP-shaped request handler returning `202`, `401`, `400`, `413`, `503` or `500`.
- `src/errors.ts` — one base error with stable machine-readable codes.

## Data flow

`WebhookRelay` verifies first and enqueues only after a valid signature. The handler returns `202` after the queue accepts the event. A worker claims an event, calls the destination and acknowledges it. A failure schedules a retry or parks the event in the DLQ. Reprocessing removes an event from the DLQ and re-queues it with attempts reset to zero.

## Reliability

Delivery is at-least-once. Redis uses `RPOPLPUSH` to move an id from ready to processing before delivery. The in-memory adapter keeps the same ready/processing distinction. Retry scheduling is deterministic given the injected clock and random source. The replay cache is bounded and evicts the oldest entry. The in-memory queue rejects new events at capacity instead of dropping old ones.

## Decisions

- Verification happens before enqueue so invalid signatures never consume queue capacity.
- A failed enqueue releases the replay key so a legitimate sender retry is not blocked.
- Queue capacity includes dead letters; operators reprocess or discard DLQ entries explicitly.
- The HTTP receiver is a handler, not a server, so applications choose their HTTP framework and lifecycle.
