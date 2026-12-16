import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";

import {
  createRedisQueue,
  createRedisQueueFromUrl,
  type RedisLike,
  RedisQueue,
  RelayError,
  type WebhookEvent,
} from "../src/index.js";

interface Bound {
  readonly value: number;
  readonly exclusive: boolean;
}

function parseBound(bound: number | string, fallback: number): Bound {
  if (typeof bound === "number") {
    return { value: bound, exclusive: false };
  }
  if (bound === "-inf") {
    return { value: Number.NEGATIVE_INFINITY, exclusive: false };
  }
  if (bound === "+inf") {
    return { value: Number.POSITIVE_INFINITY, exclusive: false };
  }
  if (bound.startsWith("(")) {
    return { value: Number(bound.slice(1)), exclusive: true };
  }
  const value = Number(bound);
  return { value: Number.isFinite(value) ? value : fallback, exclusive: false };
}

function inRange(score: number, min: Bound, max: Bound): boolean {
  const above = min.exclusive ? score > min.value : score >= min.value;
  const below = max.exclusive ? score < max.value : score <= max.value;
  return above && below;
}

class FakeRedis implements RedisLike {
  closed = false;
  private readonly hashes = new Map<string, Map<string, string>>();
  private readonly lists = new Map<string, string[]>();
  private readonly zsets = new Map<string, Map<string, number>>();

  async hset(key: string, field: string, value: string): Promise<number> {
    const hash = this.hash(key);
    const existed = hash.has(field);
    hash.set(field, value);
    return existed ? 0 : 1;
  }

  async hsetnx(key: string, field: string, value: string): Promise<number> {
    const hash = this.hash(key);
    if (hash.has(field)) {
      return 0;
    }
    hash.set(field, value);
    return 1;
  }

  async hget(key: string, field: string): Promise<string | null> {
    return this.hash(key).get(field) ?? null;
  }

  async hdel(key: string, ...fields: string[]): Promise<number> {
    const hash = this.hash(key);
    let removed = 0;
    for (const field of fields) {
      if (hash.delete(field)) {
        removed += 1;
      }
    }
    return removed;
  }

  async hlen(key: string): Promise<number> {
    return this.hash(key).size;
  }

  async lpush(key: string, ...values: string[]): Promise<number> {
    const list = this.list(key);
    list.unshift(...values);
    return list.length;
  }

  async rpoplpush(source: string, destination: string): Promise<string | null> {
    const sourceList = this.list(source);
    const value = sourceList.pop();
    if (value === undefined) {
      return null;
    }
    this.list(destination).unshift(value);
    return value;
  }

  async lrem(key: string, count: number, value: string): Promise<number> {
    const list = this.list(key);
    const matches = list
      .map((item, index) => (item === value ? index : -1))
      .filter((index) => index >= 0);
    const selected =
      count === 0 ? matches : count > 0 ? matches.slice(0, count) : matches.slice(-count);
    for (const index of selected.sort((left, right) => right - left)) {
      list.splice(index, 1);
    }
    return selected.length;
  }

  async llen(key: string): Promise<number> {
    return this.list(key).length;
  }

  async zadd(key: string, score: number, member: string): Promise<number> {
    const set = this.zset(key);
    const existed = set.has(member);
    set.set(member, score);
    return existed ? 0 : 1;
  }

  async zrem(key: string, ...members: string[]): Promise<number> {
    const set = this.zset(key);
    let removed = 0;
    for (const member of members) {
      if (set.delete(member)) {
        removed += 1;
      }
    }
    return removed;
  }

  async zrangebyscore(key: string, min: number | string, max: number | string): Promise<string[]> {
    const lower = parseBound(min, Number.NEGATIVE_INFINITY);
    const upper = parseBound(max, Number.POSITIVE_INFINITY);
    return [...this.zset(key).entries()]
      .filter(([, score]) => inRange(score, lower, upper))
      .sort(
        ([leftMember, leftScore], [rightMember, rightScore]) =>
          leftScore - rightScore || leftMember.localeCompare(rightMember),
      )
      .map(([member]) => member);
  }

  async zrange(key: string, start: number, stop: number): Promise<string[]> {
    const entries = [...this.zset(key).entries()].sort(
      ([leftMember, leftScore], [rightMember, rightScore]) =>
        leftScore - rightScore || leftMember.localeCompare(rightMember),
    );
    const end = stop < 0 ? entries.length + stop : stop;
    return entries.slice(start, end + 1).map(([member]) => member);
  }

  async zcard(key: string): Promise<number> {
    return this.zset(key).size;
  }

  async zcount(key: string, min: number | string, max: number | string): Promise<number> {
    const lower = parseBound(min, Number.NEGATIVE_INFINITY);
    const upper = parseBound(max, Number.POSITIVE_INFINITY);
    let count = 0;
    for (const score of this.zset(key).values()) {
      if (inRange(score, lower, upper)) {
        count += 1;
      }
    }
    return count;
  }

  async quit(): Promise<unknown> {
    this.closed = true;
    return "OK";
  }

  setHash(key: string, field: string, value: string): void {
    this.hash(key).set(field, value);
  }

  pushList(key: string, ...values: string[]): void {
    this.list(key).push(...values);
  }

  private hash(key: string): Map<string, string> {
    let value = this.hashes.get(key);
    if (value === undefined) {
      value = new Map<string, string>();
      this.hashes.set(key, value);
    }
    return value;
  }

  private list(key: string): string[] {
    let value = this.lists.get(key);
    if (value === undefined) {
      value = [];
      this.lists.set(key, value);
    }
    return value;
  }

  private zset(key: string): Map<string, number> {
    let value = this.zsets.get(key);
    if (value === undefined) {
      value = new Map<string, number>();
      this.zsets.set(key, value);
    }
    return value;
  }
}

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

describe("RedisQueue", () => {
  it("queues, claims and acknowledges with the Redis command surface", async () => {
    const client = new FakeRedis();
    const queue = new RedisQueue(client, {
      prefix: `t:${randomUUID()}`,
      maxEntries: 10,
    });
    await queue.enqueue(makeEvent("e1"));
    expect(await queue.size(0)).toEqual({
      ready: 1,
      processing: 0,
      delayed: 0,
      deadLetters: 0,
    });
    const claimed = await queue.claim(0);
    expect(claimed?.id).toBe("e1");
    expect(await queue.size(0)).toEqual({
      ready: 0,
      processing: 1,
      delayed: 0,
      deadLetters: 0,
    });
    await queue.ack("e1");
    expect(await queue.size(0)).toEqual({
      ready: 0,
      processing: 0,
      delayed: 0,
      deadLetters: 0,
    });
    await queue.close();
    expect(client.closed).toBe(true);
  });

  it("retries and moves events to the DLQ after max attempts", async () => {
    const client = new FakeRedis();
    const queue = new RedisQueue(client, { prefix: `t:${randomUUID()}` });
    await queue.enqueue(makeEvent("e1"));
    await queue.claim(0);
    const retry = await queue.fail("e1", {
      now: 100,
      maxAttempts: 2,
      retryAt: 500,
      error: "destination down",
    });
    expect(retry).toEqual({ status: "retry", attempts: 1 });
    expect(await queue.size(100)).toEqual({
      ready: 0,
      processing: 0,
      delayed: 1,
      deadLetters: 0,
    });
    expect(await queue.claim(499)).toBeNull();
    const second = await queue.claim(500);
    expect(second?.attempts).toBe(1);
    const dead = await queue.fail("e1", {
      now: 500,
      maxAttempts: 2,
      retryAt: 700,
      error: "destination down",
    });
    expect(dead).toEqual({ status: "dead-letter", attempts: 2 });
    const letters = await queue.listDeadLetters(10);
    expect(letters).toHaveLength(1);
    expect(letters[0]?.error).toBe("destination down");
    expect(await queue.size(500)).toMatchObject({ deadLetters: 1 });
    const requeued = await queue.requeueDeadLetters(700);
    expect(requeued).toBe(1);
    const third = await queue.claim(700);
    expect(third?.attempts).toBe(0);
  });

  it("enforces duplicate ids, capacity and configuration", async () => {
    const duplicate = new RedisQueue(new FakeRedis(), { prefix: `d:${randomUUID()}` });
    await duplicate.enqueue(makeEvent("e1"));
    await expectRejects(duplicate.enqueue(makeEvent("e1")), "duplicate_event");
    const full = new RedisQueue(new FakeRedis(), {
      prefix: `f:${randomUUID()}`,
      maxEntries: 1,
    });
    await full.enqueue(makeEvent("e1"));
    await expectRejects(full.enqueue(makeEvent("e2")), "queue_full");
    expectCode(() => new RedisQueue(null as unknown as RedisLike), "invalid_configuration");
    expectCode(() => new RedisQueue(new FakeRedis(), { prefix: "" }), "invalid_configuration");
    expectCode(() => new RedisQueue(new FakeRedis(), { maxEntries: 0 }), "invalid_configuration");
    expectCode(
      () => new RedisQueue(new FakeRedis(), { prefix: "x".repeat(65) }),
      "invalid_configuration",
    );
  });

  it("rejects malformed stored data", async () => {
    const client = new FakeRedis();
    const prefix = `m:${randomUUID()}`;
    const queue = new RedisQueue(client, { prefix });
    client.setHash(`${prefix}:events`, "bad", "{");
    client.pushList(`${prefix}:ready`, "bad");
    await expectRejects(queue.claim(0), "queue_error");

    const missingClient = new FakeRedis();
    const missingPrefix = `m2:${randomUUID()}`;
    const missingQueue = new RedisQueue(missingClient, { prefix: missingPrefix });
    missingClient.pushList(`${missingPrefix}:ready`, "missing");
    expect(await missingQueue.claim(0)).toBeNull();
  });

  it("reschedules entries that are not due yet", async () => {
    const client = new FakeRedis();
    const prefix = `n:${randomUUID()}`;
    const queue = new RedisQueue(client, { prefix });
    const id = "later";
    client.setHash(
      `${prefix}:events`,
      id,
      JSON.stringify({ event: makeEvent(id), attempts: 0, nextAttemptAt: 1000 }),
    );
    client.pushList(`${prefix}:ready`, id);
    expect(await queue.claim(0)).toBeNull();
    const claimed = await queue.claim(1000);
    expect(claimed?.id).toBe(id);
  });

  it("skips missing dead letters and rejects malformed ones", async () => {
    const client = new FakeRedis();
    const prefix = `d:${randomUUID()}`;
    const queue = new RedisQueue(client, { prefix });
    client.zadd(`${prefix}:dlq`, 0, "missing");
    expect(await queue.requeueDeadLetters(0)).toBe(0);
    expect(await queue.listDeadLetters(10)).toEqual([]);

    const bad = new FakeRedis();
    const badPrefix = `b:${randomUUID()}`;
    const badQueue = new RedisQueue(bad, { prefix: badPrefix });
    bad.setHash(`${badPrefix}:dead`, "bad", "{");
    bad.zadd(`${badPrefix}:dlq`, 0, "bad");
    await expectRejects(badQueue.listDeadLetters(10), "queue_error");
  });

  it("refuses to requeue when the event store is full", async () => {
    const client = new FakeRedis();
    const prefix = `c:${randomUUID()}`;
    const queue = new RedisQueue(client, { prefix, maxEntries: 1 });
    client.setHash(
      `${prefix}:events`,
      "live",
      JSON.stringify({ event: makeEvent("live"), attempts: 0, nextAttemptAt: 0 }),
    );
    client.setHash(
      `${prefix}:dead`,
      "dead",
      JSON.stringify({
        event: { ...makeEvent("dead"), attempts: 1 },
        error: "destination down",
        deadLetteredAt: 0,
      }),
    );
    client.zadd(`${prefix}:dlq`, 0, "dead");
    await expectRejects(queue.requeueDeadLetters(0), "queue_full");
  });

  it("creates queues from REDIS_URL-style URLs with an injectable client factory", async () => {
    await expectRejects(createRedisQueueFromUrl("not a url"), "invalid_configuration");
    await expectRejects(createRedisQueueFromUrl("http://localhost:6379"), "invalid_configuration");
    const client = new FakeRedis();
    const queue = await createRedisQueueFromUrl("redis://localhost:6379/0", {
      prefix: `u:${randomUUID()}`,
      clientFactory: () => client,
    });
    await queue.enqueue(makeEvent("e1"));
    expect((await queue.claim(0))?.id).toBe("e1");
    await queue.close();
    expect(client.closed).toBe(true);
    const direct = createRedisQueue(new FakeRedis(), { prefix: `v:${randomUUID()}` });
    expect(direct).toBeInstanceOf(RedisQueue);
  });

  it("closes clients that do not implement quit", async () => {
    const client = new FakeRedis();
    const queue = new RedisQueue(client, { prefix: `q:${randomUUID()}` });
    delete (client as { quit?: () => Promise<unknown> }).quit;
    await queue.close();
  });
});

const redisUrl = process.env.REDIS_URL;
if (redisUrl === undefined) {
  console.warn(
    "REDIS_URL is not set; skipping real Redis queue tests and using the in-memory adapter by default.",
  );
}

describe.skipIf(redisUrl === undefined)("real Redis queue when REDIS_URL is set", () => {
  it("runs the queue contract against Redis", async (context) => {
    if (redisUrl === undefined) {
      context.skip();
      return;
    }
    const prefix = `webhook-relay-test:${randomUUID()}`;
    let queue: RedisQueue | undefined;
    try {
      queue = await createRedisQueueFromUrl(redisUrl, { prefix });
      await queue.size(0);
    } catch {
      console.warn("REDIS_URL is set but Redis is not reachable; skipping real Redis queue test.");
      if (queue !== undefined) {
        await queue.close();
      }
      context.skip();
      return;
    }
    if (queue === undefined) {
      context.skip();
      return;
    }
    try {
      await queue.enqueue(makeEvent("e1"));
      const claimed = await queue.claim(0);
      expect(claimed?.id).toBe("e1");
      await queue.ack("e1");
    } finally {
      await queue.close();
    }
  });
});
