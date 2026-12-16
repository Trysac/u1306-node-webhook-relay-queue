import { createHmac, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";

import {
  HmacVerifier,
  type IncomingWebhookRequest,
  InMemoryQueue,
  type QueueStore,
  RelayError,
  type WebhookHeaders,
  WebhookRelay,
  type WebhookRelayOptions,
} from "../src/index.js";

const fixedNow = 1_700_000_000_000;
const timestamp = String(Math.floor(fixedNow / 1000));
const body = JSON.stringify({ id: "evt_1", type: "payment.succeeded" });

function signedHeaders(key: Buffer): Record<string, string> {
  const signature = createHmac("sha256", key).update(`${timestamp}.${body}`).digest("hex");
  return {
    "X-Webhook-Timestamp": timestamp,
    "X-Webhook-Signature": `sha256=${signature}`,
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

describe("WebhookRelay", () => {
  it("acknowledges accepted events with 202 and queues them", async () => {
    const key = randomBytes(32);
    const queue = new InMemoryQueue();
    const relay = new WebhookRelay({
      verifier: new HmacVerifier({ secret: key, clock: () => fixedNow }),
      queue,
      clock: () => fixedNow,
      idGenerator: () => "evt-1",
    });
    const response = await relay.handle({ headers: signedHeaders(key), body });
    expect(response.status).toBe(202);
    expect(response.headers["content-type"]).toContain("application/json");
    expect(JSON.parse(response.body)).toEqual({ id: "evt-1", status: "queued" });
    expect(await queue.size(fixedNow)).toMatchObject({ ready: 1 });
    const claimed = await queue.claim(fixedNow);
    expect(claimed?.body).toBe(body);
    expect(claimed?.headers["x-webhook-signature"]).toBe(signedHeaders(key)["X-Webhook-Signature"]);
  });

  it("rejects invalid signatures with 401 and never queues them", async () => {
    const key = randomBytes(32);
    const queue = new InMemoryQueue();
    const relay = new WebhookRelay({
      verifier: new HmacVerifier({ secret: key, clock: () => fixedNow }),
      queue,
      clock: () => fixedNow,
      idGenerator: () => "evt-1",
    });
    const response = await relay.handle({ headers: signedHeaders(randomBytes(32)), body });
    expect(response.status).toBe(401);
    expect(JSON.parse(response.body)).toMatchObject({
      error: "signature mismatch",
      code: "signature_mismatch",
    });
    expect(await queue.size(fixedNow)).toEqual({
      ready: 0,
      processing: 0,
      delayed: 0,
      deadLetters: 0,
    });
    const missing = await relay.handle({
      headers: { "X-Webhook-Timestamp": timestamp },
      body,
    });
    expect(missing.status).toBe(401);
  });

  it("rejects replayed signatures with 401", async () => {
    const key = randomBytes(32);
    const queue = new InMemoryQueue();
    const relay = new WebhookRelay({
      verifier: new HmacVerifier({ secret: key, clock: () => fixedNow }),
      queue,
      clock: () => fixedNow,
      idGenerator: () => "evt-1",
    });
    const headers = signedHeaders(key);
    expect((await relay.handle({ headers, body })).status).toBe(202);
    const replay = await relay.handle({ headers, body });
    expect(replay.status).toBe(401);
    expect(JSON.parse(replay.body).code).toBe("signature_replayed");
    expect(await queue.size(fixedNow)).toMatchObject({ ready: 1 });
  });

  it("returns 413 for bodies over the configured limit", async () => {
    const key = randomBytes(32);
    const largeBody = "12345";
    const relay = new WebhookRelay({
      verifier: new HmacVerifier({
        secret: key,
        clock: () => fixedNow,
        maxBodyBytes: 4,
      }),
      queue: new InMemoryQueue(),
    });
    const response = await relay.handle({
      headers: {
        "X-Webhook-Timestamp": timestamp,
        "X-Webhook-Signature": `sha256=${createHmac("sha256", key)
          .update(`${timestamp}.${largeBody}`)
          .digest("hex")}`,
      },
      body: largeBody,
    });
    expect(response.status).toBe(413);
  });

  it("returns 400 for malformed requests", async () => {
    const key = randomBytes(32);
    const relay = new WebhookRelay({
      verifier: new HmacVerifier({ secret: key, clock: () => fixedNow }),
      queue: new InMemoryQueue(),
    });
    const badBody = await relay.handle({
      headers: signedHeaders(key),
      body: 123 as unknown as string,
    });
    expect(badBody.status).toBe(400);
    expect(JSON.parse(badBody.body).code).toBe("invalid_request");
    const nullRequest = await relay.handle(null as unknown as IncomingWebhookRequest);
    expect(nullRequest.status).toBe(400);
    const nullHeaders = await relay.handle({
      headers: null as unknown as WebhookHeaders,
      body,
    });
    expect(nullHeaders.status).toBe(400);
  });

  it("returns 503 when the queue is full", async () => {
    const key = randomBytes(32);
    const queue = new InMemoryQueue({ maxEntries: 1 });
    await queue.enqueue({
      id: "prefill",
      receivedAt: fixedNow,
      headers: {},
      body: "{}",
    });
    const relay = new WebhookRelay({
      verifier: new HmacVerifier({ secret: key, clock: () => fixedNow }),
      queue,
      clock: () => fixedNow,
      idGenerator: () => "evt-1",
    });
    const response = await relay.handle({ headers: signedHeaders(key), body });
    expect(response.status).toBe(503);
    expect(JSON.parse(response.body).code).toBe("queue_full");
  });

  it("hides unexpected queue errors behind a 500 response", async () => {
    const key = randomBytes(32);
    const failingQueue: QueueStore = {
      enqueue: async () => {
        throw new Error("backend down");
      },
      claim: async () => null,
      ack: async () => undefined,
      fail: async () => ({ status: "retry", attempts: 1 }),
      listDeadLetters: async () => [],
      requeueDeadLetters: async () => 0,
      size: async () => ({ ready: 0, processing: 0, delayed: 0, deadLetters: 0 }),
    };
    const relay = new WebhookRelay({
      verifier: new HmacVerifier({ secret: key, clock: () => fixedNow }),
      queue: failingQueue,
    });
    const response = await relay.handle({ headers: signedHeaders(key), body });
    expect(response.status).toBe(500);
    expect(JSON.parse(response.body)).toEqual({
      error: "internal error",
      code: "internal_error",
    });
  });

  it("maps invalid generated events to 400", async () => {
    const key = randomBytes(32);
    const relay = new WebhookRelay({
      verifier: new HmacVerifier({ secret: key, clock: () => fixedNow }),
      queue: new InMemoryQueue(),
      idGenerator: () => "",
    });
    const response = await relay.handle({ headers: signedHeaders(key), body });
    expect(response.status).toBe(400);
    expect(JSON.parse(response.body).code).toBe("invalid_event");
  });

  it("uses default clock and id generator", async () => {
    const key = randomBytes(32);
    const relay = new WebhookRelay({
      verifier: new HmacVerifier({ secret: key, clock: () => fixedNow }),
      queue: new InMemoryQueue(),
    });
    const response = await relay.handle({ headers: signedHeaders(key), body });
    expect(response.status).toBe(202);
    expect(JSON.parse(response.body).id).toEqual(expect.any(String));
  });

  it("rejects invalid relay configuration", () => {
    const key = randomBytes(32);
    const queue = new InMemoryQueue();
    const verifier = new HmacVerifier({ secret: key, clock: () => fixedNow });
    expectCode(
      () => new WebhookRelay(null as unknown as WebhookRelayOptions),
      "invalid_configuration",
    );
    expectCode(
      () => new WebhookRelay({ verifier: null as unknown as HmacVerifier, queue }),
      "invalid_configuration",
    );
    expectCode(
      () => new WebhookRelay({ verifier, queue: null as unknown as QueueStore }),
      "invalid_configuration",
    );
    expectCode(
      () =>
        new WebhookRelay({
          verifier,
          queue,
          clock: "bad" as unknown as () => number,
        }),
      "invalid_configuration",
    );
    expectCode(
      () =>
        new WebhookRelay({
          verifier,
          queue,
          idGenerator: "bad" as unknown as () => string,
        }),
      "invalid_configuration",
    );
  });
});
