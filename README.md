# @trysac/node-webhook-relay-queue

[![license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Webhook receiver with configurable HMAC verification, in-memory and Redis-backed queues, exponential-backoff retries and a dead-letter queue (DLQ) that can be reprocessed.

## Why

Webhook senders retry briefly and then drop events, so a slow or failing destination loses data. This relay verifies an HMAC signature, returns `202` only after the queue accepts the event, and lets a worker deliver with backoff. Events that exhaust `maxAttempts` move to the DLQ; `reprocessDeadLetters()` re-queues them with attempts reset to zero.

## Install

Not published to npm yet. Build it from a clone, then install it from the local path:

```sh
git clone https://github.com/Trysac/u1306-node-webhook-relay-queue.git
cd u1306-node-webhook-relay-queue && npm ci && npm run build
cd ../your-project && npm install ../u1306-node-webhook-relay-queue
```

`ioredis` (>=5,<6) is only needed when `createRedisQueueFromUrl()` is used without a `clientFactory`; `RedisQueue` also accepts any object implementing the exported `RedisLike` command surface. The in-memory adapter is exported for tests and single-process use.

## Quick start

```ts
import { computeSignature, HmacVerifier, InMemoryQueue, WebhookRelay } from "@trysac/node-webhook-relay-queue";

const secret = process.env.WEBHOOK_SECRET!;
const body = JSON.stringify({ type: "ping" });
const timestamp = String(Math.floor(Date.now() / 1000));
const signature = computeSignature({ secret, timestamp, body });
const relay = new WebhookRelay({ verifier: new HmacVerifier({ secret }), queue: new InMemoryQueue() });
const response = await relay.handle({ headers: { "x-webhook-timestamp": timestamp, "x-webhook-signature": signature }, body });
console.log(response.status); // 202
```

Set `WEBHOOK_SECRET` to a non-empty value; the example does not contain a signing secret.

## Signature scheme

By default the verifier reads `x-webhook-timestamp` (Unix seconds) and `x-webhook-signature`. The signature is `sha256=<hex HMAC>` over `${timestamp}.${body}` using the shared secret. Header names, algorithm, prefix, timestamp tolerance, body limit and replay store are configurable. A bounded replay cache rejects a signature that was already accepted while its key remains in the store.

## Redis queue

```ts
import { createRedisQueueFromUrl, RelayWorker } from "@trysac/node-webhook-relay-queue";

const queue = await createRedisQueueFromUrl(process.env.REDIS_URL!);
const worker = new RelayWorker({ store: queue, send: async (event) => { console.log(event.id); } });
await worker.processOnce();
```

Failed deliveries are retried with exponential backoff and equal jitter. After `maxAttempts` the event moves to the DLQ. `reprocessDeadLetters(queue)` re-queues parked events with a fresh attempt count.

## How to verify

```sh
npm install
npm test
```

## API

- `HmacVerifier` / `createHmacVerifier(options)` — verifies `${timestamp}.${body}`, checks tolerance and replay, returns a frozen `VerifiedWebhook`, and exposes `release(verified)` to delete the replay key when the store supports `delete()`.
- `computeSignature(input)` — creates `prefix + hex` for the same scheme.
- `ReplayCache` — bounded `has`/`add`/`delete`/`clear` replay store; `normalizeHeaders()` lower-cases names and caps stored values.
- `WebhookRelay` — `handle({ headers, body })` returns `202`, `400`, `401`, `413`, `500` or `503` with a JSON body.
- `InMemoryQueue`, `RedisQueue`, `createRedisQueue(client, options)`, `createRedisQueueFromUrl(url, options)` — `QueueStore` adapters for ready, processing, retry and dead-letter state.
- `reprocessDeadLetters(store, options)` — re-queues DLQ entries through the store.
- `RelayWorker` — `processOnce(now?)` claims, sends, acknowledges or schedules a retry/DLQ transition.
- `computeBackoffDelay(attempt, options)` — exponential delay with equal jitter by default.

Constructor options: `HmacVerifier` takes `secret` (required), `algorithm`, `signatureHeader`, `timestampHeader`, `prefix`, `timestampToleranceSeconds`, `maxBodyBytes`, `maxReplayEntries`, `replayStore` and `clock`. `WebhookRelay` takes `verifier`, `queue`, `clock` and `idGenerator`. `RelayWorker` takes `store`, `send`, `maxAttempts`, `backoff` and `clock`.

Errors extend `RelayError` and expose a stable `code`: `invalid_configuration`, `invalid_request`, `payload_too_large`, `missing_signature`, `missing_timestamp`, `invalid_timestamp`, `timestamp_out_of_tolerance`, `signature_mismatch`, `signature_replayed`, `invalid_event`, `duplicate_event`, `event_not_found`, `queue_full`, `queue_error`, `internal_error`.

## Limits and security

Bodies default to 1,048,576 bytes; `maxBodyBytes` accepts 1 to 100,000,000. Timestamp tolerance is 300 seconds by default and accepts 0 to 86,400. The signature hex is 1 to 512 characters with even length. The replay cache holds 10,000 entries by default and evicts the oldest. Normalized stored headers keep at most 100 headers and 8,192 characters per value. In-memory and Redis queues default to 10,000 events; Redis parses stored events/dead letters up to 2,000,000 characters. `RelayWorker` defaults to 5 attempts and accepts 1 to 100. Backoff base defaults to 1000 ms and max to 60,000 ms. Error text returned or stored is capped at 200 characters by `toErrorMessage`. See [docs/SECURITY.md](docs/SECURITY.md) for the threat model.

## Development

```sh
npm run lint
npm run typecheck
npm test
npm run build
```

## License

MIT
