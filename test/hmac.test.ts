import { createHmac, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";

import {
  computeSignature,
  createHmacVerifier,
  HmacVerifier,
  type HmacVerifierOptions,
  normalizeHeaders,
  RelayError,
  ReplayCache,
  type ReplayStore,
  type WebhookHeaders,
} from "../src/index.js";

const now = 1_700_000_000_000;
const timestamp = String(Math.floor(now / 1000));
const body = JSON.stringify({ id: "evt_1", type: "payment.succeeded" });

function digest(key: Buffer, value: string, algorithm = "sha256"): string {
  return createHmac(algorithm, key).update(`${timestamp}.${value}`).digest("hex");
}

function signedHeaders(key: Buffer, value: string, prefix = "sha256="): Record<string, string> {
  return {
    "X-Webhook-Timestamp": timestamp,
    "X-Webhook-Signature": `${prefix}${digest(key, value)}`,
  };
}

function expectCode(action: () => unknown, code: string): void {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(RelayError);
    expect((error as RelayError).code).toBe(code);
    return;
  }
  throw new Error(`expected error code ${code}`);
}

describe("Generic HMAC verifier with valid, invalid and replayed-signature tests", () => {
  it("accepts a valid signature", () => {
    const key = randomBytes(32);
    const verifier = createHmacVerifier({ secret: key, clock: () => now });
    const headers = signedHeaders(key, body);
    const result = verifier.verify({ headers, body });
    expect(result.timestamp).toBe(Number(timestamp));
    expect(result.body).toBe(body);
    expect(result.signature).toMatch(/^[0-9a-f]+$/);
    expect(result.headers["x-webhook-signature"]).toBe(headers["X-Webhook-Signature"]);
  });

  it("rejects invalid signatures with signature mismatch", () => {
    const key = randomBytes(32);
    const verifier = new HmacVerifier({ secret: key, clock: () => now });
    const headers = signedHeaders(key, body);
    expectCode(() => verifier.verify({ headers, body: `${body} ` }), "signature_mismatch");
    expectCode(
      () => verifier.verify({ headers: signedHeaders(randomBytes(32), body), body }),
      "signature_mismatch",
    );
  });

  it("rejects a replayed-signature", () => {
    const key = randomBytes(32);
    const verifier = new HmacVerifier({ secret: key, clock: () => now });
    const headers = signedHeaders(key, body);
    verifier.verify({ headers, body });
    expectCode(() => verifier.verify({ headers, body }), "signature_replayed");
  });

  it("enforces timestamp tolerance", () => {
    const key = randomBytes(32);
    const headers = signedHeaders(key, body);
    const old = new HmacVerifier({ secret: key, clock: () => now + 301_000 });
    expectCode(() => old.verify({ headers, body }), "timestamp_out_of_tolerance");
    const future = new HmacVerifier({ secret: key, clock: () => now - 301_000 });
    expectCode(() => future.verify({ headers, body }), "timestamp_out_of_tolerance");
    const verifier = new HmacVerifier({ secret: key, clock: () => now });
    expectCode(
      () =>
        verifier.verify({
          headers: {
            "X-Webhook-Timestamp": "not-a-number",
            "X-Webhook-Signature": `sha256=${digest(key, body)}`,
          },
          body,
        }),
      "invalid_timestamp",
    );
    expectCode(
      () =>
        verifier.verify({
          headers: { "X-Webhook-Signature": `sha256=${digest(key, body)}` },
          body,
        }),
      "missing_timestamp",
    );
  });

  it("reports a missing signature header", () => {
    const key = randomBytes(32);
    const verifier = new HmacVerifier({ secret: key, clock: () => now });
    expectCode(
      () => verifier.verify({ headers: { "X-Webhook-Timestamp": timestamp }, body }),
      "missing_signature",
    );
  });

  it("supports configurable algorithm, headers and prefix", () => {
    const key = randomBytes(32);
    const signature = createHmac("sha512", key).update(`${timestamp}.${body}`).digest("hex");
    const verifier = new HmacVerifier({
      secret: key,
      clock: () => now,
      algorithm: "sha512",
      signatureHeader: "X-Signature",
      timestampHeader: "X-Timestamp",
      prefix: "v2=",
    });
    const result = verifier.verify({
      headers: { "X-Timestamp": timestamp, "X-Signature": `v2=${signature}` },
      body,
    });
    expect(result.signature).toBe(signature);
  });

  it("supports an empty prefix", () => {
    const key = randomBytes(32);
    const verifier = new HmacVerifier({ secret: key, clock: () => now, prefix: "" });
    const signature = createHmac("sha256", key).update(`${timestamp}.${body}`).digest("hex");
    const result = verifier.verify({
      headers: { "X-Webhook-Timestamp": timestamp, "X-Webhook-Signature": signature },
      body,
    });
    expect(result.signature).toBe(signature);
  });

  it("accepts a single array header value and rejects ambiguous duplicates", () => {
    const key = randomBytes(32);
    const verifier = new HmacVerifier({ secret: key, clock: () => now });
    const signature = `sha256=${digest(key, body)}`;
    const result = verifier.verify({
      headers: {
        "x-webhook-timestamp": [timestamp],
        "x-webhook-signature": [signature],
      },
      body,
    });
    expect(result.signature).toBe(signature.slice("sha256=".length));
    expectCode(
      () =>
        verifier.verify({
          headers: {
            "x-webhook-timestamp": [timestamp, timestamp],
            "x-webhook-signature": [signature],
          },
          body,
        }),
      "missing_timestamp",
    );
  });

  it("rejects malformed signature encodings", () => {
    const key = randomBytes(32);
    const verifier = new HmacVerifier({ secret: key, clock: () => now });
    for (const value of ["sha256=", "sha256=zz", "sha256=abc", "sha256=abcd", "md5=00"]) {
      expectCode(
        () =>
          verifier.verify({
            headers: { "X-Webhook-Timestamp": timestamp, "X-Webhook-Signature": value },
            body,
          }),
        "signature_mismatch",
      );
    }
  });

  it("enforces the body size limit", () => {
    const key = randomBytes(32);
    const largeBody = "12345";
    const verifier = new HmacVerifier({ secret: key, clock: () => now, maxBodyBytes: 4 });
    expectCode(
      () => verifier.verify({ headers: signedHeaders(key, largeBody), body: largeBody }),
      "payload_too_large",
    );
  });

  it("rejects malformed request objects", () => {
    const key = randomBytes(32);
    const verifier = new HmacVerifier({ secret: key, clock: () => now });
    expectCode(
      () => verifier.verify({ headers: signedHeaders(key, body), body: 1 as unknown as string }),
      "invalid_request",
    );
    expectCode(
      () => verifier.verify({ headers: null as unknown as WebhookHeaders, body }),
      "invalid_request",
    );
    expectCode(
      () => verifier.verify(null as unknown as { headers: WebhookHeaders; body: string }),
      "invalid_request",
    );
  });

  it("releases replay keys after a downstream failure", () => {
    const key = randomBytes(32);
    const seen = new Set<string>();
    const store: ReplayStore = {
      has: (value) => seen.has(value),
      add: (value) => {
        seen.add(value);
      },
      delete: (value) => seen.delete(value),
    };
    const verifier = new HmacVerifier({ secret: key, clock: () => now, replayStore: store });
    const headers = signedHeaders(key, body);
    const result = verifier.verify({ headers, body });
    verifier.release(result);
    expect(() => verifier.verify({ headers, body })).not.toThrow();
    expect(seen.size).toBe(1);
  });

  it("works with a replay store that cannot delete", () => {
    const key = randomBytes(32);
    const store: ReplayStore = { has: () => false, add: () => undefined };
    const verifier = new HmacVerifier({ secret: key, clock: () => now, replayStore: store });
    const result = verifier.verify({ headers: signedHeaders(key, body), body });
    verifier.release(result);
  });

  it("rejects invalid verifier configuration", () => {
    const key = randomBytes(32);
    expectCode(() => new HmacVerifier({ secret: "" }), "invalid_configuration");
    expectCode(() => new HmacVerifier({ secret: new Uint8Array() }), "invalid_configuration");
    expectCode(
      () => new HmacVerifier({ secret: key, algorithm: "no-such-algorithm" }),
      "invalid_configuration",
    );
    expectCode(
      () => new HmacVerifier({ secret: key, signatureHeader: " " }),
      "invalid_configuration",
    );
    expectCode(
      () => new HmacVerifier({ secret: key, timestampHeader: "" }),
      "invalid_configuration",
    );
    expectCode(
      () => new HmacVerifier({ secret: key, timestampToleranceSeconds: -1 }),
      "invalid_configuration",
    );
    expectCode(
      () => new HmacVerifier({ secret: key, timestampToleranceSeconds: 1.5 }),
      "invalid_configuration",
    );
    expectCode(
      () => new HmacVerifier({ secret: key, timestampToleranceSeconds: 86_401 }),
      "invalid_configuration",
    );
    expectCode(() => new HmacVerifier({ secret: key, maxBodyBytes: 0 }), "invalid_configuration");
    expectCode(
      () => new HmacVerifier({ secret: key, maxReplayEntries: 0 }),
      "invalid_configuration",
    );
    expectCode(
      () => new HmacVerifier({ secret: key, prefix: "x".repeat(129) }),
      "invalid_configuration",
    );
    expectCode(
      () => new HmacVerifier({ secret: key, replayStore: {} as unknown as ReplayStore }),
      "invalid_configuration",
    );
    expectCode(
      () => new HmacVerifier({ secret: key, clock: "bad" as unknown as () => number }),
      "invalid_configuration",
    );
    expectCode(
      () => new HmacVerifier(null as unknown as HmacVerifierOptions),
      "invalid_configuration",
    );
    const badClock = new HmacVerifier({ secret: key, clock: () => Number.NaN });
    expectCode(
      () => badClock.verify({ headers: signedHeaders(key, body), body }),
      "invalid_configuration",
    );
  });

  it("computes signatures compatible with the verifier", () => {
    const key = randomBytes(32);
    const expected = `sha256=${createHmac("sha256", key)
      .update(`${timestamp}.${body}`)
      .digest("hex")}`;
    expect(computeSignature({ secret: key, timestamp, body })).toBe(expected);
    const sha512 = `v1=${createHmac("sha512", key).update(`${timestamp}.${body}`).digest("hex")}`;
    expect(
      computeSignature({
        secret: key,
        timestamp: Number(timestamp),
        body,
        algorithm: "sha512",
        prefix: "v1=",
      }),
    ).toBe(sha512);
    expectCode(
      () => computeSignature({ secret: key, timestamp: "abc", body }),
      "invalid_configuration",
    );
    expectCode(
      () => computeSignature({ secret: key, timestamp, body: 1 as unknown as string }),
      "invalid_request",
    );
    expectCode(() => computeSignature({ secret: "", timestamp, body }), "invalid_configuration");
    expectCode(
      () => computeSignature({ secret: key, timestamp, body, algorithm: "no-such" }),
      "invalid_configuration",
    );
  });

  it("bounds the replay cache", () => {
    const cache = new ReplayCache(2);
    expect(cache.size).toBe(0);
    cache.add("a");
    cache.add("a");
    expect(cache.size).toBe(1);
    cache.add("b");
    cache.add("c");
    expect(cache.has("a")).toBe(false);
    expect(cache.has("b")).toBe(true);
    expect(cache.has("c")).toBe(true);
    expect(cache.delete("b")).toBe(true);
    expect(cache.has("b")).toBe(false);
    cache.clear();
    expect(cache.size).toBe(0);
    expectCode(() => new ReplayCache(0), "invalid_configuration");
  });

  it("normalizes headers within limits", () => {
    const headers: Record<string, string | readonly string[] | undefined> = {
      "Content-Type": "application/json",
      "x-array": ["a", "b"],
      "x-empty": undefined,
      "x-long": "a".repeat(9000),
    };
    for (let index = 0; index < 101; index += 1) {
      headers[`x-${index}`] = "v";
    }
    const normalized = normalizeHeaders(headers);
    expect(Object.isFrozen(normalized)).toBe(true);
    expect(normalized["content-type"]).toBe("application/json");
    expect(normalized["x-array"]).toBe("a,b");
    expect(normalized["x-empty"]).toBeUndefined();
    expect(normalized["x-long"]).toHaveLength(8192);
    expect(Object.keys(normalized).length).toBeLessThanOrEqual(100);
  });
});
