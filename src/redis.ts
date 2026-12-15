import {
  ConfigurationError,
  DuplicateEventError,
  EventNotFoundError,
  InvalidEventError,
  InvalidRequestError,
  QueueError,
  QueueFullError,
  toErrorMessage,
} from "./errors.js";
import type {
  DeadLetter,
  FailOptions,
  FailResult,
  QueuedEvent,
  QueueSize,
  QueueStore,
  RequeueOptions,
  WebhookEvent,
} from "./queue.js";

const MAX_SERIALIZED_EVENT_CHARS = 2_000_000;

/** Minimal Redis command surface used by {@link RedisQueue}. */
export interface RedisLike {
  hset(key: string, field: string, value: string): Promise<number>;
  hsetnx(key: string, field: string, value: string): Promise<number>;
  hget(key: string, field: string): Promise<string | null>;
  hdel(key: string, ...fields: string[]): Promise<number>;
  hlen(key: string): Promise<number>;
  lpush(key: string, ...values: string[]): Promise<number>;
  rpoplpush(source: string, destination: string): Promise<string | null>;
  lrem(key: string, count: number, value: string): Promise<number>;
  llen(key: string): Promise<number>;
  zadd(key: string, score: number, member: string): Promise<number>;
  zrem(key: string, ...members: string[]): Promise<number>;
  zrangebyscore(key: string, min: number | string, max: number | string): Promise<string[]>;
  zrange(key: string, start: number, stop: number): Promise<string[]>;
  zcard(key: string): Promise<number>;
  zcount(key: string, min: number | string, max: number | string): Promise<number>;
  quit?(): Promise<unknown>;
}

/** Options for {@link RedisQueue}. */
export interface RedisQueueOptions {
  readonly prefix?: string;
  readonly maxEntries?: number;
}

/** Options for {@link createRedisQueueFromUrl}. */
export interface RedisQueueUrlOptions extends RedisQueueOptions {
  readonly clientFactory?: (url: string) => RedisLike | Promise<RedisLike>;
}

interface StoredEntry {
  readonly event: WebhookEvent;
  readonly attempts: number;
  readonly nextAttemptAt: number;
}

interface Keys {
  readonly events: string;
  readonly ready: string;
  readonly processing: string;
  readonly retry: string;
  readonly dead: string;
  readonly dlq: string;
}

/** Redis-backed queue with ready, processing, retry and dead-letter structures. */
export class RedisQueue implements QueueStore {
  private readonly client: RedisLike;
  private readonly maxEntries: number;
  private readonly keys: Keys;

  constructor(client: RedisLike, options: RedisQueueOptions = {}) {
    if (typeof client !== "object" || client === null) {
      throw new ConfigurationError("Redis client is required");
    }
    const prefix = options.prefix ?? "webhook-relay";
    if (typeof prefix !== "string" || prefix.length === 0 || prefix.length > 64) {
      throw new ConfigurationError("prefix must be 1-64 characters");
    }
    const maxEntries = options.maxEntries ?? 10_000;
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new ConfigurationError("maxEntries must be a positive integer");
    }
    this.client = client;
    this.maxEntries = maxEntries;
    this.keys = {
      events: `${prefix}:events`,
      ready: `${prefix}:ready`,
      processing: `${prefix}:processing`,
      retry: `${prefix}:retry`,
      dead: `${prefix}:dead`,
      dlq: `${prefix}:dlq`,
    };
  }

  async enqueue(event: WebhookEvent): Promise<void> {
    assertEvent(event);
    const currentSize =
      (await this.client.hlen(this.keys.events)) + (await this.client.zcard(this.keys.dlq));
    if (currentSize >= this.maxEntries) {
      throw new QueueFullError(`queue capacity of ${this.maxEntries} events reached`);
    }
    const inserted = await this.client.hsetnx(
      this.keys.events,
      event.id,
      JSON.stringify({ event, attempts: 0, nextAttemptAt: 0 }),
    );
    if (inserted === 0) {
      throw new DuplicateEventError(`event ${event.id} already exists`);
    }
    await this.client.lpush(this.keys.ready, event.id);
  }

  async claim(now: number): Promise<QueuedEvent | null> {
    assertNow(now);
    await this.promoteDue(now);
    for (let index = 0; index < 100; index += 1) {
      const id = await this.client.rpoplpush(this.keys.ready, this.keys.processing);
      if (id === null) {
        return null;
      }
      const raw = await this.client.hget(this.keys.events, id);
      if (raw === null) {
        await this.client.lrem(this.keys.processing, 0, id);
        continue;
      }
      const entry = parseEntry(raw, id);
      if (entry.nextAttemptAt > now) {
        await this.client.lrem(this.keys.processing, 0, id);
        await this.client.zadd(this.keys.retry, entry.nextAttemptAt, id);
        continue;
      }
      return { ...entry.event, attempts: entry.attempts };
    }
    return null;
  }

  async ack(eventId: string): Promise<void> {
    await this.client.lrem(this.keys.processing, 0, eventId);
    await this.client.hdel(this.keys.events, eventId);
    await this.client.zrem(this.keys.retry, eventId);
  }

  async fail(eventId: string, options: FailOptions): Promise<FailResult> {
    assertNow(options.now);
    if (!Number.isInteger(options.maxAttempts) || options.maxAttempts < 1) {
      throw new ConfigurationError("maxAttempts must be a positive integer");
    }
    if (typeof options.retryAt !== "number" || !Number.isFinite(options.retryAt)) {
      throw new InvalidRequestError("retryAt must be a finite epoch millisecond value");
    }
    const raw = await this.client.hget(this.keys.events, eventId);
    if (raw === null) {
      await this.client.lrem(this.keys.processing, 0, eventId);
      throw new EventNotFoundError(`event ${eventId} is not being processed`);
    }
    const entry = parseEntry(raw, eventId);
    const attempts = entry.attempts + 1;
    if (attempts >= options.maxAttempts) {
      await this.client.hdel(this.keys.events, eventId);
      await this.client.lrem(this.keys.processing, 0, eventId);
      await this.client.zrem(this.keys.retry, eventId);
      const dead: DeadLetter = {
        event: { ...entry.event, attempts },
        error: toErrorMessage(options.error),
        deadLetteredAt: options.now,
      };
      await this.client.hset(this.keys.dead, eventId, JSON.stringify(dead));
      await this.client.zadd(this.keys.dlq, options.now, eventId);
      return { status: "dead-letter", attempts };
    }
    const updated: StoredEntry = {
      event: entry.event,
      attempts,
      nextAttemptAt: options.retryAt,
    };
    await this.client.hset(this.keys.events, eventId, JSON.stringify(updated));
    await this.client.lrem(this.keys.processing, 0, eventId);
    await this.client.zadd(this.keys.retry, options.retryAt, eventId);
    return { status: "retry", attempts };
  }

  async listDeadLetters(limit = 50): Promise<readonly DeadLetter[]> {
    assertLimit(limit);
    const ids = await this.client.zrange(this.keys.dlq, 0, limit - 1);
    const letters: DeadLetter[] = [];
    for (const id of ids) {
      const raw = await this.client.hget(this.keys.dead, id);
      if (raw === null) {
        continue;
      }
      letters.push(parseDeadLetter(raw, id));
    }
    return letters;
  }

  async requeueDeadLetters(now: number, options: RequeueOptions = {}): Promise<number> {
    assertNow(now);
    const limit = options.limit ?? 100;
    assertLimit(limit);
    if (options.ids !== undefined && options.ids.length > 1000) {
      throw new ConfigurationError("ids must contain at most 1000 entries");
    }
    const ids = options.ids ?? (await this.client.zrange(this.keys.dlq, 0, limit - 1));
    let count = 0;
    for (const id of ids) {
      const raw = await this.client.hget(this.keys.dead, id);
      if (raw === null) {
        await this.client.zrem(this.keys.dlq, id);
        continue;
      }
      const dead = parseDeadLetter(raw, id);
      const currentSize = await this.client.hlen(this.keys.events);
      if (currentSize >= this.maxEntries) {
        throw new QueueFullError(`queue capacity of ${this.maxEntries} events reached`);
      }
      const removed = await this.client.zrem(this.keys.dlq, id);
      if (removed === 0) {
        continue;
      }
      await this.client.hdel(this.keys.dead, id);
      const entry: StoredEntry = {
        event: dead.event,
        attempts: 0,
        nextAttemptAt: now,
      };
      await this.client.hset(this.keys.events, id, JSON.stringify(entry));
      await this.client.lpush(this.keys.ready, id);
      count += 1;
    }
    return count;
  }

  async size(now: number): Promise<QueueSize> {
    assertNow(now);
    const [ready, processing, delayed, deadLetters] = await Promise.all([
      this.client.llen(this.keys.ready),
      this.client.llen(this.keys.processing),
      this.client.zcount(this.keys.retry, now + 1, "+inf"),
      this.client.zcard(this.keys.dlq),
    ]);
    return { ready, processing, delayed, deadLetters };
  }

  async close(): Promise<void> {
    const quit = this.client.quit;
    if (typeof quit === "function") {
      await quit.call(this.client);
    }
  }

  private async promoteDue(now: number): Promise<void> {
    const due = await this.client.zrangebyscore(this.keys.retry, "-inf", now);
    for (const id of due) {
      const removed = await this.client.zrem(this.keys.retry, id);
      if (removed === 1) {
        await this.client.lpush(this.keys.ready, id);
      }
    }
  }
}

/** Creates a {@link RedisQueue} around an existing client. */
export function createRedisQueue(client: RedisLike, options: RedisQueueOptions = {}): RedisQueue {
  return new RedisQueue(client, options);
}

/** Creates a Redis queue from a `redis://` or `rediss://` URL. */
export async function createRedisQueueFromUrl(
  url: string,
  options: RedisQueueUrlOptions = {},
): Promise<RedisQueue> {
  assertRedisUrl(url);
  const factory = options.clientFactory;
  const client = factory === undefined ? await defaultRedisFactory(url) : await factory(url);
  return new RedisQueue(client, options);
}

function assertRedisUrl(url: string): void {
  if (typeof url !== "string" || url.length === 0 || url.length > 2048) {
    throw new ConfigurationError("REDIS_URL must be a redis:// or rediss:// URL");
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ConfigurationError("REDIS_URL must be a redis:// or rediss:// URL");
  }
  if (parsed.protocol !== "redis:" && parsed.protocol !== "rediss:") {
    throw new ConfigurationError("REDIS_URL must be a redis:// or rediss:// URL");
  }
}

async function defaultRedisFactory(url: string): Promise<RedisLike> {
  try {
    const module = await import("ioredis");
    const candidate =
      (module as { default?: unknown }).default ?? (module as { Redis?: unknown }).Redis;
    if (typeof candidate !== "function") {
      throw new ConfigurationError("ioredis did not export a Redis constructor");
    }
    const Constructor = candidate as new (
      url: string,
      options?: Record<string, unknown>,
    ) => RedisLike;
    return new Constructor(url, { maxRetriesPerRequest: 1 });
  } catch (error) {
    if (error instanceof ConfigurationError) {
      throw error;
    }
    throw new ConfigurationError("ioredis is required for Redis-backed queues");
  }
}

function parseEntry(raw: string, id: string): StoredEntry {
  if (raw.length > MAX_SERIALIZED_EVENT_CHARS) {
    throw new QueueError(`stored event ${id} exceeds the serialized size limit`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new QueueError(`stored event ${id} is not valid JSON`);
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new QueueError(`stored event ${id} is not an object`);
  }
  const record = parsed as Record<string, unknown>;
  const event = record.event;
  if (!isWebhookEvent(event)) {
    throw new QueueError(`stored event ${id} has an invalid payload`);
  }
  const attempts = record.attempts;
  if (typeof attempts !== "number" || !Number.isInteger(attempts) || attempts < 0) {
    throw new QueueError(`stored event ${id} has invalid attempts`);
  }
  const nextAttemptAt = record.nextAttemptAt;
  if (typeof nextAttemptAt !== "number" || !Number.isFinite(nextAttemptAt)) {
    throw new QueueError(`stored event ${id} has an invalid schedule`);
  }
  return { event, attempts, nextAttemptAt };
}

function parseDeadLetter(raw: string, id: string): DeadLetter {
  if (raw.length > MAX_SERIALIZED_EVENT_CHARS) {
    throw new QueueError(`stored dead letter ${id} exceeds the serialized size limit`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new QueueError(`stored dead letter ${id} is not valid JSON`);
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new QueueError(`stored dead letter ${id} is not an object`);
  }
  const record = parsed as Record<string, unknown>;
  const event = record.event;
  if (!isWebhookEvent(event)) {
    throw new QueueError(`stored dead letter ${id} has an invalid event`);
  }
  const attempts = (event as unknown as { attempts?: unknown }).attempts;
  if (typeof attempts !== "number" || !Number.isInteger(attempts) || attempts < 0) {
    throw new QueueError(`stored dead letter ${id} has invalid attempts`);
  }
  const error = record.error;
  if (typeof error !== "string") {
    throw new QueueError(`stored dead letter ${id} has an invalid error`);
  }
  const deadLetteredAt = record.deadLetteredAt;
  if (typeof deadLetteredAt !== "number" || !Number.isFinite(deadLetteredAt)) {
    throw new QueueError(`stored dead letter ${id} has an invalid timestamp`);
  }
  return {
    event: { ...event, attempts },
    error,
    deadLetteredAt,
  };
}

function isWebhookEvent(value: unknown): value is WebhookEvent {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  if (typeof record.id !== "string" || record.id.length === 0 || record.id.length > 200) {
    return false;
  }
  if (typeof record.body !== "string") {
    return false;
  }
  if (typeof record.receivedAt !== "number" || !Number.isFinite(record.receivedAt)) {
    return false;
  }
  if (typeof record.headers !== "object" || record.headers === null) {
    return false;
  }
  for (const header of Object.values(record.headers)) {
    if (typeof header !== "string") {
      return false;
    }
  }
  return true;
}

function assertEvent(event: WebhookEvent): void {
  if (typeof event !== "object" || event === null) {
    throw new InvalidEventError("event must be an object");
  }
  if (typeof event.id !== "string" || event.id.length === 0 || event.id.length > 200) {
    throw new InvalidEventError("event id must be 1-200 characters");
  }
  if (typeof event.body !== "string") {
    throw new InvalidEventError("event body must be a string");
  }
  if (typeof event.receivedAt !== "number" || !Number.isFinite(event.receivedAt)) {
    throw new InvalidEventError("event receivedAt must be finite");
  }
  if (typeof event.headers !== "object" || event.headers === null) {
    throw new InvalidEventError("event headers must be an object");
  }
}

function assertNow(now: number): void {
  if (typeof now !== "number" || !Number.isFinite(now)) {
    throw new InvalidRequestError("now must be a finite epoch millisecond value");
  }
}

function assertLimit(limit: number): void {
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
    throw new ConfigurationError("limit must be an integer between 1 and 1000");
  }
}
