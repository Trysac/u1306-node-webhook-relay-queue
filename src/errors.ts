/** Stable, machine-readable error codes exposed by the library. */
export type RelayErrorCode =
  | "invalid_configuration"
  | "invalid_request"
  | "payload_too_large"
  | "missing_signature"
  | "missing_timestamp"
  | "invalid_timestamp"
  | "timestamp_out_of_tolerance"
  | "signature_mismatch"
  | "signature_replayed"
  | "invalid_event"
  | "duplicate_event"
  | "event_not_found"
  | "queue_full"
  | "queue_error"
  | "internal_error";

/** Base error for every failure raised by the relay. */
export class RelayError extends Error {
  readonly code: RelayErrorCode;

  constructor(code: RelayErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
    this.code = code;
  }
}

/** Invalid verifier, worker or relay configuration. */
export class ConfigurationError extends RelayError {
  constructor(message: string) {
    super("invalid_configuration", message);
  }
}

/** The request cannot be processed as supplied. */
export class InvalidRequestError extends RelayError {
  constructor(message: string) {
    super("invalid_request", message);
  }
}

/** The request body exceeds the configured limit. */
export class PayloadTooLargeError extends RelayError {
  constructor(message: string) {
    super("payload_too_large", message);
  }
}

/** Signature, timestamp or replay failures. */
export type SignatureErrorCode =
  | "missing_signature"
  | "missing_timestamp"
  | "invalid_timestamp"
  | "timestamp_out_of_tolerance"
  | "signature_mismatch"
  | "signature_replayed";

/** A webhook signature could not be accepted. */
export class SignatureError extends RelayError {
  constructor(code: SignatureErrorCode, message: string) {
    super(code, message);
  }
}

/** A queue operation failed. */
export class QueueError extends RelayError {
  constructor(message: string) {
    super("queue_error", message);
  }
}

/** The queue reached its configured capacity. */
export class QueueFullError extends RelayError {
  constructor(message: string) {
    super("queue_full", message);
  }
}

/** An event id was enqueued twice. */
export class DuplicateEventError extends RelayError {
  constructor(message: string) {
    super("duplicate_event", message);
  }
}

/** An event is not in the expected queue state. */
export class EventNotFoundError extends RelayError {
  constructor(message: string) {
    super("event_not_found", message);
  }
}

/** The event payload is structurally invalid. */
export class InvalidEventError extends RelayError {
  constructor(message: string) {
    super("invalid_event", message);
  }
}

/**
 * Converts an unknown thrown value to a short, log-safe message.
 *
 * Control characters are collapsed and the result is capped at `maxLength`
 * characters (200 by default).
 */
export function toErrorMessage(error: unknown, maxLength = 200): string {
  const limit = Number.isInteger(maxLength) && maxLength > 0 && maxLength <= 1000 ? maxLength : 200;
  let raw: string;
  if (error instanceof Error) {
    raw = error.message;
  } else if (typeof error === "string") {
    raw = error;
  } else {
    raw = "unknown error";
  }
  const normalized = Array.from(raw)
    .map((character) => {
      const code = character.charCodeAt(0);
      return code <= 31 || code === 127 ? " " : character;
    })
    .join("")
    .replace(/\s+/g, " ")
    .trim();
  if (normalized.length === 0) {
    return "unknown error";
  }
  return normalized.length > limit ? `${normalized.slice(0, limit - 1)}…` : normalized;
}
