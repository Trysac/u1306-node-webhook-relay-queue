# Project record: node-webhook-relay-queue

## Objective

Provide a framework-agnostic TypeScript library that verifies webhook HMAC signatures with configurable algorithm, signature header, timestamp header, prefix and timestamp tolerance; acknowledges accepted events with `202`; queues them in memory or Redis; delivers with exponential backoff and jitter; and moves exhausted events to a dead-letter queue that can be re-queued. The public package is `@trysac/node-webhook-relay-queue`, MIT licensed and published as ES modules with type declarations.

## Scope

In scope:

- Generic HMAC verification over `${timestamp}.${body}` with configurable algorithm, signature header, timestamp header, prefix and timestamp tolerance, plus a bounded replay cache.
- A framework-agnostic `WebhookRelay` handler that returns `202` after enqueue, `401` for signature failures, `413` for oversized bodies, `400` for invalid requests/events, `503` for queue-full and `500` for other errors.
- `QueueStore` implementations: `InMemoryQueue` and `RedisQueue`, plus `createRedisQueue`, `createRedisQueueFromUrl` and `reprocessDeadLetters`.
- `RelayWorker` delivery step with exponential backoff, equal jitter, `maxAttempts` and DLQ transition.
- Tests under `test/` for backoff, errors and HMAC verification, including valid, invalid and replayed-signature coverage.

Out of scope:

- A bound HTTP server, framework middleware/adapters, a scheduler/daemon, a UI, and destination-specific delivery clients. The relay is a handler and the worker sends through a caller-supplied `send` function.
- Exactly-once delivery. The queue and worker provide at-least-once processing; destinations must be idempotent.
- Secret storage or rotation, global logging, rate limiting and payload schema validation.
- Publishing to a package registry. The specification says publishing is prepared but never uploaded.

## Timeline

| Date | Milestone |
|---|---|
| 2026 | Repository created from the factory utility template. |

## Effort metrics

| Metric | Value | Source |
|---|---|---|
| Tokens (input / output) | 1105946 / 206841 | factory ledger |
| Hours (human) | pending measurement | time log |
| Cost (USD) | 0.4136 | factory ledger |

## Factory run u1306 (measured from API usage)

| Date (UTC) | Phase | Model | Batch | Input | Output | Cache write | Cache read | Cost (USD) |
|---|---|---|---|---|---|---|---|---|
| 2026-12-15 | generation | deepseek-v4.1-flash-1017 | yes | 4007 | 65182 | 0 | 0 | 0.0794 |
| 2026-12-15 | generation | deepseek-v4.1-flash-1017 | yes | 470 | 121929 | 0 | 3840 | 0.1465 |
| 2026-12-15 | fix-1 | glm-5.3 | no | 47123 | 963 | 0 | 114240 | 0.0999 |
| 2026-12-15 | audit | deepseek-v4.1-flash-1017 | no | 180471 | 3264 | 0 | 733312 | 0.0625 |
| 2026-12-15 | docs | deepseek-v4.1-flash-1017 | no | 22483 | 15503 | 0 | 0 | 0.0253 |

Total: $0.4136. Prices: huawei line, as measured by its adapter. Providers serve the current version of each model id, so the date tells which version answered; versions, launch stages and price sources per line are in the factory's model register (docs/MODELS.md).

### Run summary

| Field | Value |
|---|---|
| Configuration | config-3 |
| Generation model | deepseek-v4.1-flash-1017 |
| Generation effort | high |
| Fix rounds | 1 |
| Elapsed (queue to ready) | 306.9 min |

| Round | Gate results |
|---|---|
| 0 | lint+format failed |
| 1 | lint+format ok, types ok, security ok, semgrep ok, tests ok, docs ok, secrets ok, audit ok, osv ok |
