# Testing

## Local gates

The supplied tests are Vitest files under `test/`. Install dependencies and run the suite:

```sh
npm install
npm test
```

The source tree in this repository contains `test/backoff.test.ts`, `test/errors.test.ts` and `test/hmac.test.ts`. No queue, Redis, relay or worker test files are present in the supplied tree.

## Determinism

Tests inject clocks and the backoff `random` source. `test/hmac.test.ts` creates keys with `crypto.randomBytes` and computes expected HMACs with Node `crypto`; no test calls a live model or remote service. `test/backoff.test.ts` uses fixed base/max delays and `random: () => 0`, `0.5`, `1`, `-0.1` and `NaN`.

## Redis tier

No Redis integration test is present in the supplied test files, and the tests do not read `REDIS_URL`. `RedisQueue` is implemented but not exercised by a test file here.

## What is covered

- `test/backoff.test.ts` — exponential cap, equal jitter with injected random, `jitter: false`, cap at `maxDelayMs`, minimum delay 1, and `invalid_configuration` for attempt 0, base 0, max below base, and random values outside [0,1).
- `test/errors.test.ts` — stable codes and class names for every exported error class, `RelayError` cause chain, and `toErrorMessage` whitespace/control-character normalization, `"unknown error"` fallback and 200-character default/truncation.
- `test/hmac.test.ts` — valid signature acceptance; body/key mismatch; replayed signature; timestamp tolerance (past and future); invalid and missing timestamp; missing signature; custom algorithm, headers and prefix; empty prefix; single array header accepted; duplicate timestamp array treated as missing; malformed signature encodings.
