import { randomUUID } from "node:crypto";

import {
  ConfigurationError,
  InvalidEventError,
  InvalidRequestError,
  PayloadTooLargeError,
  QueueFullError,
  SignatureError,
  toErrorMessage,
} from "./errors.js";
import type { HmacVerifier, VerifiedWebhook, WebhookHeaders } from "./hmac.js";
import type { QueueStore, WebhookEvent } from "./queue.js";

/** Incoming webhook request. */
export interface IncomingWebhookRequest {
  readonly headers: WebhookHeaders;
  readonly body: string;
}

/** HTTP status returned by the relay handler. */
export type RelayStatus = 202 | 400 | 401 | 413 | 500 | 503;

/** Framework-agnostic HTTP response. */
export interface RelayResponse {
  readonly status: RelayStatus;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

/** Options for {@link WebhookRelay}. */
export interface WebhookRelayOptions {
  readonly verifier: HmacVerifier;
  readonly queue: QueueStore;
  readonly clock?: () => number;
  readonly idGenerator?: () => string;
}

/** Verifies webhooks and enqueues accepted events. */
export class WebhookRelay {
  private readonly verifier: HmacVerifier;
  private readonly queue: QueueStore;
  private readonly clock: () => number;
  private readonly idGenerator: () => string;

  constructor(options: WebhookRelayOptions) {
    if (typeof options !== "object" || options === null) {
      throw new ConfigurationError("relay options are required");
    }
    const verifier = options.verifier;
    if (verifier === undefined || verifier === null || typeof verifier.verify !== "function") {
      throw new ConfigurationError("verifier is required");
    }
    const queue = options.queue;
    if (queue === undefined || queue === null || typeof queue.enqueue !== "function") {
      throw new ConfigurationError("queue is required");
    }
    const clock = options.clock ?? Date.now;
    if (typeof clock !== "function") {
      throw new ConfigurationError("clock must be a function");
    }
    const idGenerator = options.idGenerator ?? randomUUID;
    if (typeof idGenerator !== "function") {
      throw new ConfigurationError("idGenerator must be a function");
    }
    this.verifier = verifier;
    this.queue = queue;
    this.clock = clock;
    this.idGenerator = idGenerator;
  }

  /** Handles one webhook request. Accepted events return 202; bad signatures return 401. */
  async handle(request: IncomingWebhookRequest): Promise<RelayResponse> {
    if (
      typeof request !== "object" ||
      request === null ||
      typeof request.body !== "string" ||
      typeof request.headers !== "object" ||
      request.headers === null
    ) {
      return errorResponse(400, "invalid_request", "invalid request body");
    }
    let verified: VerifiedWebhook | undefined;
    try {
      verified = this.verifier.verify({ headers: request.headers, body: request.body });
      const event: WebhookEvent = {
        id: this.idGenerator(),
        receivedAt: this.clock(),
        headers: verified.headers,
        body: verified.body,
      };
      await this.queue.enqueue(event);
      return jsonResponse(202, { id: event.id, status: "queued" });
    } catch (error) {
      if (verified !== undefined) {
        this.verifier.release(verified);
      }
      return this.toResponse(error);
    }
  }

  private toResponse(error: unknown): RelayResponse {
    if (error instanceof PayloadTooLargeError) {
      return errorResponse(413, error.code, error.message);
    }
    if (error instanceof SignatureError) {
      return errorResponse(401, error.code, error.message);
    }
    if (error instanceof QueueFullError) {
      return errorResponse(503, error.code, error.message);
    }
    if (error instanceof InvalidRequestError || error instanceof InvalidEventError) {
      return errorResponse(400, error.code, error.message);
    }
    return errorResponse(500, "internal_error", "internal error");
  }
}

function jsonResponse(status: RelayStatus, body: Record<string, unknown>): RelayResponse {
  return Object.freeze({
    status,
    headers: Object.freeze({
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    }),
    body: JSON.stringify(body),
  });
}

function errorResponse(
  status: Exclude<RelayStatus, 202>,
  code: string,
  message: string,
): RelayResponse {
  return jsonResponse(status, {
    error: toErrorMessage(message, 200),
    code,
  });
}
