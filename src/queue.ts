import {
  ConfigurationError,
  DuplicateEventError,
  EventNotFoundError,
  InvalidEventError,
  InvalidRequestError,
  QueueFullError,
  toErrorMessage,
} from "./errors.js";

/** An event accepted from a webhook sender. */
export interface WebhookEvent {
  readonly id: string;
  readonly receivedAt: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

/** An event claimed for delivery. */
export interface QueuedEvent extends WebhookEvent {
  readonly attempts: number;
}

/** A failed event parked in the dead-letter queue. */
export interface DeadLetter {
  readonly event: QueuedEvent;
  readonly error: string;
  readonly deadLetteredAt: number;
}

/** Queue counters. */
export interface QueueSize {
  readonly ready: number;
  readonly processing: number;
  readonly delayed: number;
  readonly deadLetters: number;
}

/** Options for recording a delivery failure. */
export interface FailOptions {
  readonly now: number;
  readonly maxAttempts: number;
  readonly retryAt: number;
  readonly error: string;
}

/** Result of recording a delivery failure. */
export interface FailResult {
  readonly status: "retry" | "dead-letter";
  readonly attempts: number;
}

/** Options for re-queuing dead letters. */
export interface RequeueOptions {
  readonly ids?: readonly string[];
  readonly limit?: number;
}

/** Queue abstraction used by the relay and worker. */
export interface QueueStore {
  enqueue(event: WebhookEvent): Promise<void>;
  claim(now: number): Promise<QueuedEvent | null>;
  ack(eventId: string): Promise<void>;
  fail(eventId: string, options: FailOptions): Promise<FailResult>;
  listDeadLetters(limit?: number): Promise<readonly DeadLetter[]>;
  requeueDeadLetters(now: number, options?: RequeueOptions): Promise<number>;
  size(now: number): Promise<QueueSize>;
  close?(): Promise<void>;
}

/** Options for {@link InMemoryQueue}. */
export interface InMemoryQueueOptions {
  readonly maxEntries?: number;
}

interface Entry {
  readonly event: WebhookEvent;
  attempts: number;
  nextAttemptAt: number;
  state: "ready" | "processing";
}

/** Bounded in-process queue. Useful for tests and single-process deployments. */
export class InMemoryQueue implements QueueStore {
  private readonly entries = new Map<string, Entry>();
  private readonly order: string[] = [];
  private readonly dead = new Map<string, DeadLetter>();
  private readonly maxEntries: number;

  constructor(options: InMemoryQueueOptions = {}) {
    const maxEntries = options.maxEntries ?? 10_000;
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new ConfigurationError("maxEntries must be a positive integer");
    }
    this.maxEntries = maxEntries;
  }

  async enqueue(event: WebhookEvent): Promise<void> {
    assertEvent(event);
    if (this.entries.has(event.id) || this.dead.has(event.id)) {
      throw new DuplicateEventError(`event ${event.id} already exists`);
    }
    if (this.entries.size + this.dead.size >= this.maxEntries) {
      throw new QueueFullError(`queue capacity of ${this.maxEntries} events reached`);
    }
    this.entries.set(event.id, {
      event,
      attempts: 0,
      nextAttemptAt: 0,
      state: "ready",
    });
    this.order.push(event.id);
  }

  async claim(now: number): Promise<QueuedEvent | null> {
    assertNow(now);
    for (let index = 0; index < this.order.length; index += 1) {
      const id = this.order[index];
      if (id === undefined) {
        continue;
      }
      const entry = this.entries.get(id);
      if (entry === undefined) {
        this.order.splice(index, 1);
        index -= 1;
        continue;
      }
      if (entry.state !== "ready" || entry.nextAttemptAt > now) {
        continue;
      }
      this.order.splice(index, 1);
      entry.state = "processing";
      return { ...entry.event, attempts: entry.attempts };
    }
    return null;
  }

  async ack(eventId: string): Promise<void> {
    if (!this.entries.has(eventId)) {
      return;
    }
    this.entries.delete(eventId);
    const index = this.order.indexOf(eventId);
    if (index >= 0) {
      this.order.splice(index, 1);
    }
  }

  async fail(eventId: string, options: FailOptions): Promise<FailResult> {
    assertNow(options.now);
    if (!Number.isInteger(options.maxAttempts) || options.maxAttempts < 1) {
      throw new ConfigurationError("maxAttempts must be a positive integer");
    }
    if (typeof options.retryAt !== "number" || !Number.isFinite(options.retryAt)) {
      throw new InvalidRequestError("retryAt must be a finite epoch millisecond value");
    }
    const entry = this.entries.get(eventId);
    if (entry === undefined || entry.state !== "processing") {
      throw new EventNotFoundError(`event ${eventId} is not being processed`);
    }
    const attempts = entry.attempts + 1;
    if (attempts >= options.maxAttempts) {
      this.entries.delete(eventId);
      this.dead.set(eventId, {
        event: { ...entry.event, attempts },
        error: toErrorMessage(options.error),
        deadLetteredAt: options.now,
      });
      return { status: "dead-letter", attempts };
    }
    entry.attempts = attempts;
    entry.nextAttemptAt = options.retryAt;
    entry.state = "ready";
    this.order.push(eventId);
    return { status: "retry", attempts };
  }

  async listDeadLetters(limit = 50): Promise<readonly DeadLetter[]> {
    assertLimit(limit);
    const values = Array.from(this.dead.values()).sort(
      (left, right) => left.deadLetteredAt - right.deadLetteredAt,
    );
    return values.slice(0, limit);
  }

  async requeueDeadLetters(now: number, options: RequeueOptions = {}): Promise<number> {
    assertNow(now);
    const limit = options.limit ?? 100;
    assertLimit(limit);
    if (options.ids !== undefined && options.ids.length > 1000) {
      throw new ConfigurationError("ids must contain at most 1000 entries");
    }
    const ids = options.ids ?? Array.from(this.dead.keys()).slice(0, limit);
    let count = 0;
    for (const id of ids) {
      const dead = this.dead.get(id);
      if (dead === undefined) {
        continue;
      }
      this.dead.delete(id);
      this.entries.set(id, {
        event: dead.event,
        attempts: 0,
        nextAttemptAt: now,
        state: "ready",
      });
      this.order.push(id);
      count += 1;
    }
    return count;
  }

  async size(now: number): Promise<QueueSize> {
    assertNow(now);
    let ready = 0;
    let processing = 0;
    let delayed = 0;
    for (const entry of this.entries.values()) {
      if (entry.state === "processing") {
        processing += 1;
      } else if (entry.nextAttemptAt > now) {
        delayed += 1;
      } else {
        ready += 1;
      }
    }
    return { ready, processing, delayed, deadLetters: this.dead.size };
  }

  async close(): Promise<void> {
    this.entries.clear();
    this.order.length = 0;
    this.dead.clear();
  }
}

/** Options for {@link reprocessDeadLetters}. */
export interface ReprocessDeadLettersOptions {
  readonly now?: number;
  readonly ids?: readonly string[];
  readonly limit?: number;
}

/** Re-queues dead letters through the supplied store. */
export async function reprocessDeadLetters(
  store: QueueStore,
  options: ReprocessDeadLettersOptions = {},
): Promise<number> {
  const now = options.now ?? Date.now();
  const requeueOptions: RequeueOptions = {
    ...(options.ids !== undefined ? { ids: options.ids } : {}),
    ...(options.limit !== undefined ? { limit: options.limit } : {}),
  };
  return store.requeueDeadLetters(now, requeueOptions);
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
