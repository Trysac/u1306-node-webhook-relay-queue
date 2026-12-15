import { describe, expect, it } from "vitest";

import {
  InMemoryQueue,
  type QueuedEvent,
  type QueueStore,
  RelayError,
  RelayWorker,
  type RelayWorkerOptions,
  reprocessDeadLetters,
  type WebhookEvent,
} from "../src/index.js";

function makeEvent(id: string): WebhookEvent {
  return {
    id,
    receivedAt: 1_700_000_000_000,
    headers: { "content-type": "application/json" },
    body: "{}",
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

async function expectRejects(promise: Promise<unknown>, code: string): Promise<void> {
  await expect(promise).rejects.toMatchObject({ code });
}

describe("RelayWorker", () => {
  it("delivers and acknowledges an event", async () => {
    const queue = new InMemoryQueue();
    await queue.enqueue(makeEvent("e1"));
    const sent: string[] = [];
    const worker = new RelayWorker({
      store: queue,
      send: (event) => {
        sent.push(event.id);
      },
    });
    const result = await worker.processOnce(0);
    expect(result).toEqual({ status: "delivered", eventId: "e1", attempts: 0 });
    expect(sent).toEqual(["e1"]);
    expect(await queue.size(0)).toEqual({
      ready: 0,
      processing: 0,
      delayed: 0,
      deadLetters: 0,
    });
  });

  it("returns idle when no event is due", async () => {
    const queue = new InMemoryQueue();
    const worker = new RelayWorker({ store: queue, send: () => undefined });
    expect(await worker.processOnce()).toEqual({ status: "idle" });
    expect(await worker.processOnce(0)).toEqual({ status: "idle" });
  });

  it("retries delivery with exponential backoff and jitter", async () => {
    const queue = new InMemoryQueue();
    await queue.enqueue(makeEvent("e1"));
    let attempts = 0;
    const worker = new RelayWorker({
      store: queue,
      send: () => {
        attempts += 1;
        if (attempts === 1) {
          throw "destination down";
        }
      },
      maxAttempts: 3,
      backoff: {
        baseDelayMs: 1000,
        maxDelayMs: 10_000,
        jitter: true,
        random: () => 0.5,
      },
    });
    const first = await worker.processOnce(0);
    expect(first).toEqual({
      status: "retry",
      eventId: "e1",
      attempts: 1,
      delayMs: 750,
    });
    expect(await worker.processOnce(749)).toEqual({ status: "idle" });
    const second = await worker.processOnce(750);
    expect(second).toEqual({ status: "delivered", eventId: "e1", attempts: 1 });
  });

  it("moves events to the DLQ after max attempts and reprocesses with zero lost events", async () => {
    const queue = new InMemoryQueue();
    await queue.enqueue(makeEvent("e1"));
    let up = false;
    const worker = new RelayWorker({
      store: queue,
      send: () => {
        if (!up) {
          throw new Error("destination down");
        }
      },
      maxAttempts: 2,
      backoff: { baseDelayMs: 100, maxDelayMs: 1000, jitter: false },
    });
    const first = await worker.processOnce(0);
    expect(first).toEqual({
      status: "retry",
      eventId: "e1",
      attempts: 1,
      delayMs: 100,
    });
    const second = await worker.processOnce(100);
    expect(second).toEqual({
      status: "dead-letter",
      eventId: "e1",
      attempts: 2,
      delayMs: 200,
    });
    const dead = await queue.listDeadLetters();
    expect(dead).toHaveLength(1);
    expect(dead[0]?.error).toBe("destination down");
    expect(await queue.size(100)).toEqual({
      ready: 0,
      processing: 0,
      delayed: 0,
      deadLetters: 1,
    });
    expect(await reprocessDeadLetters(queue, { now: 200 })).toBe(1);
    up = true;
    const third = await worker.processOnce(200);
    expect(third).toEqual({ status: "delivered", eventId: "e1", attempts: 0 });
    expect(await queue.size(200)).toEqual({
      ready: 0,
      processing: 0,
      delayed: 0,
      deadLetters: 0,
    });
  });

  it("rejects invalid worker configuration", () => {
    const queue = new InMemoryQueue();
    expectCode(
      () => new RelayWorker(null as unknown as RelayWorkerOptions),
      "invalid_configuration",
    );
    expectCode(
      () =>
        new RelayWorker({
          store: null as unknown as QueueStore,
          send: () => undefined,
        }),
      "invalid_configuration",
    );
    expectCode(
      () =>
        new RelayWorker({
          store: queue,
          send: null as unknown as (event: QueuedEvent) => void,
        }),
      "invalid_configuration",
    );
    expectCode(
      () => new RelayWorker({ store: queue, send: () => undefined, maxAttempts: 0 }),
      "invalid_configuration",
    );
    expectCode(
      () => new RelayWorker({ store: queue, send: () => undefined, maxAttempts: 101 }),
      "invalid_configuration",
    );
    expectCode(
      () =>
        new RelayWorker({
          store: queue,
          send: () => undefined,
          clock: "bad" as unknown as () => number,
        }),
      "invalid_configuration",
    );
  });

  it("rejects a non-finite processing time", async () => {
    const worker = new RelayWorker({ store: new InMemoryQueue(), send: () => undefined });
    await expectRejects(worker.processOnce(Number.NaN), "invalid_request");
  });
});
