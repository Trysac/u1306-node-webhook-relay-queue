# Security

## Reporting a vulnerability

Do not open a public issue for a suspected vulnerability. Report it privately to the maintainers through the repository security advisory channel. Include the affected version, a minimal reproducer and the expected impact. Never include real webhook secrets, tokens or customer data.

## Threat model

The relay treats the incoming body and headers as untrusted. `RelayWorker` does not inspect the destination response; it handles only a thrown or rejected `send` result. The shared webhook secret is trusted and must be supplied through a secret manager or environment variable, never committed.

Assets:

- The webhook signing secret.
- Accepted event bodies, which may contain business data.
- Destination availability and the integrity of the delivery queue.

Defended:

- Forged requests without a valid HMAC over `${timestamp}.${body}`.
- Replayed signatures recorded in the configured `ReplayStore`; the default `ReplayCache` is bounded and evicts the oldest entry.
- Timestamps outside `timestampToleranceSeconds` (default 300, allowed 0 to 86,400) and malformed timestamps (1 to 12 digits).
- Missing, malformed or mismatched signature headers; digest comparison uses `crypto.timingSafeEqual`.
- Request bodies larger than `maxBodyBytes` (default 1,048,576; allowed 1 to 100,000,000).
- Bounded in-memory and Redis queues (`maxEntries`, default 10,000) return `QueueFullError` instead of unbounded growth.
- Error text through `toErrorMessage` collapses control characters and caps output at 200 characters by default.

Not defended:

- Replay across processes or hosts when the default in-memory `ReplayCache` is used. A shared store must implement `has()` and `add()` and optionally `delete()`.
- Replay keys evicted from a full bounded replay cache while their timestamp is still within tolerance.
- Redis transport or at-rest security. `createRedisQueueFromUrl` accepts `redis://` and `rediss://`; use TLS, private networking and Redis access controls.
- Destination authentication, authorization, payload schema validation or business-logic idempotency.
- Secret rotation, secret storage, global logging, rate limiting or denial-of-service protection beyond the body and queue limits above.
- A compromised process, runtime or supplied `send`, `clock`, `random`, `idGenerator` or Redis client.

## Signature verification

The verifier computes HMAC over the exact UTF-8 string `${timestamp}.${body}`. Defaults: algorithm `sha256`, signature header `x-webhook-signature`, timestamp header `x-webhook-timestamp`, prefix `sha256=`, tolerance 300 seconds, max body 1,048,576 bytes and replay cache 10,000 entries. The signature header is trimmed, the prefix is stripped, and the remainder must be even-length hex of 1 to 512 characters. `ReplayCache.add` evicts the oldest entry when full. `HmacVerifier.release(verified)` deletes the replay key if the store supports `delete`; `WebhookRelay` calls `release` when enqueue fails after verification.

## Limits

- Request body: 1,048,576 bytes by default; configurable from 1 to 100,000,000.
- Timestamp tolerance: 300 seconds by default; configurable from 0 to 86,400.
- Signature hex: 1 to 512 characters, even length.
- Replay cache: 10,000 entries by default; oldest-entry eviction.
- In-memory queue: 10,000 events by default; capacity includes dead letters.
- Redis queue: 10,000 events by default; size counts the events hash plus the dead-letter zset.
- Serialized Redis event or dead letter: 2,000,000 characters maximum when parsing stored data.
- Normalized stored headers: at most 100 headers and 8,192 characters per value; header names 1 to 200 characters.
- Worker attempts: 5 by default; accepts 1 to 100.
- Backoff: base 1000 ms and max 60,000 ms by default; attempts must be positive integers.
- Queue list/requeue limit: 1 to 1000; explicit `ids` arrays are limited to 1000 entries.
- Error text: 200 characters by default; `toErrorMessage` accepts a positive integer up to 1000, otherwise uses 200.

## Operational guidance

- Rotate the webhook secret using the sender and receiver together.
- Keep the timestamp tolerance small enough for your sender clock skew and large enough to avoid false rejects.
- Use `rediss://` or private networking for Redis when events contain sensitive data.
- Treat delivery as at-least-once and make destinations idempotent by event id.
- Monitor DLQ size and reprocess in bounded batches.
- Never log request bodies, signatures or the secret. The relay does not configure logging globally.
