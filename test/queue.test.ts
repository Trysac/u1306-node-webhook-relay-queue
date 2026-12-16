import { describe, expect, it } from "vitest";

import {
  InMemoryQueue,
  RelayError,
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

async function makeDead(queue: InMemoryQueue, id: string, now = 0): Promise<void> {
  await queue.enqueue(makeEvent(id));
  const claimed = await queue.claim(now);
  expect(claimed?.id).toBe(id);
  await queue.fail(id, {
    now,
    maxAttempts: 1,
    retryAt: now + 1,
    error: "destination down",
  });
}

describe("InMemoryQueue", () => {
  it("uses an in-memory adapter by default and tracks state", async () => {
    const queue = new InMemoryQueue();
    await queue.enqueue(makeEvent("e1"));
    expect(await queue.size(0)).toEqual({
      ready: 1,
      processing: 0,
      delayed: 0,
      deadLetters: 0,
    });
    const claimed = await queue.claim(0);
    expect(claimed).toEqual({ ...makeEvent("e1"), attempts: 0 });
    expect(await queue.size(0)).toEqual({
      ready: 0,
      processing: 1,
      delayed: 0,
      deadLetters: 0,
    });
    await queue.ack("e1");
    await queue.ack("missing");
    expect(await queue.size(0)).toEqual({
      ready: 0,
      processing: 0,
      delayed: 0,
      deadLetters: 0,
    });
  });

  it("retries after the scheduled delay", async () => {
    const queue = new InMemoryQueue();
    await queue.enqueue(makeEvent("e1"));
    await queue.claim(0);
    const result = await queue.fail("e1", {
      now: 100,
      maxAttempts: 3,
      retryAt: 500,
      error: "destination down",
    });
    expect(result).toEqual({ status: "retry", attempts: 1 });
    expect(await queue.size(100)).toEqual({
      ready: 0,
      processing: 0,
      delayed: 1,
      deadLetters: 0,
    });
    expect(await queue.claim(499)).toBeNull();
    const retried = await queue.claim(500);
    expect(retried?.attempts).toBe(1);
  });

  it("moves an event to the DLQ after max attempts", async () => {
    const queue = new InMemoryQueue();
    await queue.enqueue(makeEvent("e1"));
    await queue.claim(0);
    const result = await queue.fail("e1", {
      now: 0,
      maxAttempts: 1,
      retryAt: 100,
      error: "destination down",
    });
    expect(result).toEqual({ status: "dead-letter", attempts: 1 });
    expect(await queue.listDeadLetters(10)).toEqual([
      {
        event: { ...makeEvent("e1"), attempts: 1 },
        error: "destination down",
        deadLetteredAt: 0,
      },
    ]);
    expect(await queue.size(0)).toEqual({
      ready: 0,
      processing: 0,
      delayed: 0,
      deadLetters: 1,
    });
  });

  it("re-queues DLQ events and resets attempts", async () => {
    const queue = new InMemoryQueue();
    await makeDead(queue, "e1");
    expect(await queue.requeueDeadLetters(50)).toBe(1);
    const claimed = await queue.claim(50);
    expect(claimed?.attempts).toBe(0);
  });

  it("re-queues DLQ events through the command helper", async () => {
    const queue = new InMemoryQueue();
    await makeDead(queue, "e1");
    expect(await reprocessDeadLetters(queue, { now: 10, limit: 10 })).toBe(1);
    expect(await queue.size(10)).toMatchObject({ ready: 1, deadLetters: 0 });
  });

  it("selects dead letters by id or limit", async () => {
    const queue = new InMemoryQueue();
    await makeDead(queue, "e1");
    await makeDead(queue, "e2");
    expect(await queue.requeueDeadLetters(100, { ids: ["missing"] })).toBe(0);
    expect(await queue.requeueDeadLetters(100, { ids: ["e2"] })).toBe(1);
    expect(await queue.requeueDeadLetters(100, { limit: 1 })).toBe(1);
  });

  it("rejects duplicate ids and capacity overflows", async () => {
    const duplicate = new InMemoryQueue();
    await duplicate.enqueue(makeEvent("e1"));
    await expectRejects(duplicate.enqueue(makeEvent("e1")), "duplicate_event");
    const full = new InMemoryQueue({ maxEntries: 1 });
    await full.enqueue(makeEvent("e1"));
    await expectRejects(full.enqueue(makeEvent("e2")), "queue_full");
  });

  it("rejects invalid events and queue arguments", async () => {
    const queue = new InMemoryQueue();
    await expectRejects(queue.enqueue(null as unknown as WebhookEvent), "invalid_event");
    await expectRejects(queue.enqueue({ ...makeEvent("x"), id: "" }), "invalid_event");
    await expectRejects(
      queue.enqueue({ ...makeEvent("x"), body: 1 as unknown as string }),
      "invalid_event",
    );
    await expectRejects(
      queue.enqueue({ ...makeEvent("x"), receivedAt: Number.NaN }),
      "invalid_event",
    );
    await expectRejects(
      queue.enqueue({
        ...makeEvent("x"),
        headers: null as unknown as Record<string, string>,
      }),
      "invalid_event",
    );
    await expectRejects(queue.claim(Number.NaN), "invalid_request");
    await expectRejects(queue.size(Number.NaN), "invalid_request");
    await expectRejects(queue.requeueDeadLetters(Number.NaN), "invalid_request");
    await expectRejects(
      queue.fail("missing", { now: 0, maxAttempts: 1, retryAt: 1, error: "x" }),
      "event_not_found",
    );
    await expectRejects(queue.listDeadLetters(0), "invalid_configuration");
    await expectRejects(queue.listDeadLetters(1001), "invalid_configuration");
    await expectRejects(queue.requeueDeadLetters(0, { limit: 0 }), "invalid_configuration");
    await expectRejects(
      queue.requeueDeadLetters(0, { ids: Array.from({ length: 1001 }, () => "x") }),
      "invalid_configuration",
    );
    expectCode(() => new InMemoryQueue({ maxEntries: 0 }), "invalid_configuration");
  });

  it("rejects failures for events that are not being processed", async () => {
    const queue = new InMemoryQueue();
    await queue.enqueue(makeEvent("e1"));
    await expectRejects(
      queue.fail("e1", { now: 0, maxAttempts: 3, retryAt: 1, error: "x" }),
      "event_not_found",
    );
    await queue.claim(0);
    await expectRejects(
      queue.fail("e1", { now: Number.NaN, maxAttempts: 3, retryAt: 1, error: "x" }),
      "invalid_request",
    );
    await expectRejects(
      queue.fail("e1", { now: 0, maxAttempts: 0, retryAt: 1, error: "x" }),
      "invalid_configuration",
    );
    await expectRejects(
      queue.fail("e1", { now: 0, maxAttempts: 3, retryAt: Number.NaN, error: "x" }),
      "invalid_request",
    );
  });

  it("clears state on close", async () => {
    const queue = new InMemoryQueue();
    await queue.enqueue(makeEvent("e1"));
    await queue.close();
    expect(await queue.size(0)).toEqual({
      ready: 0,
      processing: 0,
      delayed: 0,
      deadLetters: 0,
    });
  });
});
