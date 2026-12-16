import { ConfigurationError } from "./errors.js";

/** Default first retry delay in milliseconds. */
export const DEFAULT_BASE_DELAY_MS = 1000;
/** Default maximum retry delay in milliseconds. */
export const DEFAULT_MAX_DELAY_MS = 60_000;

/** Options for {@link computeBackoffDelay}. */
export interface BackoffOptions {
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly jitter?: boolean;
  readonly random?: () => number;
}

/**
 * Computes an exponential backoff delay with optional equal jitter.
 *
 * Attempt 1 uses the base delay; each later attempt doubles it until the cap.
 */
export function computeBackoffDelay(attempt: number, options: BackoffOptions = {}): number {
  if (!Number.isInteger(attempt) || attempt < 1) {
    throw new ConfigurationError("attempt must be a positive integer");
  }
  const baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
  const maxDelayMs = options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
  if (!Number.isInteger(baseDelayMs) || baseDelayMs < 1) {
    throw new ConfigurationError("baseDelayMs must be a positive integer");
  }
  if (!Number.isInteger(maxDelayMs) || maxDelayMs < baseDelayMs) {
    throw new ConfigurationError(
      "maxDelayMs must be an integer greater than or equal to baseDelayMs",
    );
  }
  const cap = Math.min(maxDelayMs, Math.floor(baseDelayMs * 2 ** Math.min(attempt - 1, 30)));
  if (options.jitter === false) {
    return cap;
  }
  const random = options.random ?? Math.random;
  const sample = random();
  if (!Number.isFinite(sample) || sample < 0 || sample >= 1) {
    throw new ConfigurationError("random must return a number in [0, 1)");
  }
  const half = cap / 2;
  return Math.max(1, Math.floor(half + sample * half));
}
