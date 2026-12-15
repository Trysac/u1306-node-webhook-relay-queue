import { describe, expect, it } from "vitest";

import {
  ConfigurationError,
  DuplicateEventError,
  EventNotFoundError,
  InvalidEventError,
  InvalidRequestError,
  PayloadTooLargeError,
  QueueError,
  QueueFullError,
  RelayError,
  SignatureError,
  toErrorMessage,
} from "../src/index.js";

describe("errors", () => {
  it("exposes stable machine-readable codes", () => {
    const cases: Array<[RelayError, string]> = [
      [new ConfigurationError("bad config"), "invalid_configuration"],
      [new InvalidRequestError("bad request"), "invalid_request"],
      [new PayloadTooLargeError("too large"), "payload_too_large"],
      [new SignatureError("signature_mismatch", "signature mismatch"), "signature_mismatch"],
      [new SignatureError("signature_replayed", "signature replayed"), "signature_replayed"],
      [new QueueError("queue failed"), "queue_error"],
      [new QueueFullError("queue full"), "queue_full"],
      [new DuplicateEventError("duplicate"), "duplicate_event"],
      [new EventNotFoundError("missing"), "event_not_found"],
      [new InvalidEventError("invalid event"), "invalid_event"],
    ];
    for (const [error, code] of cases) {
      expect(error).toBeInstanceOf(RelayError);
      expect(error.code).toBe(code);
      expect(error.name).toBe(error.constructor.name);
    }
  });

  it("preserves the cause chain", () => {
    const cause = new Error("root cause");
    const error = new RelayError("queue_error", "queue failed", { cause });
    expect(error.cause).toBe(cause);
  });

  it("formats short log-safe messages", () => {
    expect(toErrorMessage(new Error("boom"))).toBe("boom");
    expect(toErrorMessage(" line one\nline two ")).toBe("line one line two");
    expect(toErrorMessage({})).toBe("unknown error");
    expect(toErrorMessage(new Error(""))).toBe("unknown error");
    const long = "a".repeat(300);
    const formatted = toErrorMessage(long);
    expect(formatted).toHaveLength(200);
    expect(formatted.endsWith("…")).toBe(true);
    expect(toErrorMessage(long, 0)).toHaveLength(200);
    expect(toErrorMessage(long, 5000)).toHaveLength(200);
    expect(toErrorMessage(long, 10)).toHaveLength(10);
  });
});
