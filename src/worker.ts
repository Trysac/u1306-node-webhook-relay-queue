import { type BackoffOptions, computeBackoffDelay } from "./backoff.js";
import { ConfigurationError, InvalidRequestError, toErrorMessage } from "./errors.js";
import type { QueuedEvent, QueueStore } from "./queue.js";

/** Sends one queued event to its destination. */
export type EventSender = (event: QueuedEvent) => Promise<void> | void;

/** Options for {@link RelayWorker}. */
export interface RelayWorkerOptions {
  readonly store: QueueStore;
  readonly send: EventSender;
  readonly maxAttempts?: number;
  readonly backoff?: BackoffOptions;
  readonly clock?: () => number;
}

/** Outcome of one delivery attempt. */
export interface ProcessResult {
  readonly status: "idle" | "delivered" | "retry" | "dead-letter";
  readonly eventId?: string;
  readonly attempts?: number;
  readonly delayMs?: number;
}

/** Claims, sends and settles queued webhook events. */
export class RelayWorker {
  private readonly store: QueueStore;
  private readonly send: EventSender;
  private readonly maxAttempts: number;
  private readonly backoff: BackoffOptions;
  private readonly clock: () => number;

  constructor(options: RelayWorkerOptions) {
    if (typeof options !== "object" || options === null) {
      throw new ConfigurationError("worker options are required");
    }
    if (
      options.store === undefined ||
      options.store === null ||
      typeof options.store !== "object"
    ) {
      throw new ConfigurationError("store is required");
    }
    if (typeof options.send !== "function") {
      throw new ConfigurationError("send must be a function");
    }
    const maxAttempts = options.maxAttempts ?? 5;
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 100) {
      throw new ConfigurationError("maxAttempts must be an integer between 1 and 100");
    }
    const clock = options.clock ?? Date.now;
    if (typeof clock !== "function") {
      throw new ConfigurationError("clock must be a function");
    }
    this.store = options.store;
    this.send = options.send;
    this.maxAttempts = maxAttempts;
    this.backoff = options.backoff ?? {};
    this.clock = clock;
  }

  /** Processes at most one event. */
  async processOnce(now?: number): Promise<ProcessResult> {
    const at = now ?? this.clock();
    if (typeof at !== "number" || !Number.isFinite(at)) {
      throw new InvalidRequestError("now must be a finite epoch millisecond value");
    }
    const event = await this.store.claim(at);
    if (event === null) {
      return { status: "idle" };
    }
    try {
      await this.send(event);
      await this.store.ack(event.id);
      return { status: "delivered", eventId: event.id, attempts: event.attempts };
    } catch (error) {
      const nextAttempt = event.attempts + 1;
      const delayMs = computeBackoffDelay(nextAttempt, this.backoff);
      const failure = await this.store.fail(event.id, {
        now: at,
        maxAttempts: this.maxAttempts,
        retryAt: at + delayMs,
        error: toErrorMessage(error),
      });
      return {
        status: failure.status,
        eventId: event.id,
        attempts: failure.attempts,
        delayMs,
      };
    }
  }
}
