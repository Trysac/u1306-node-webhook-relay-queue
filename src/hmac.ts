import { createHmac, timingSafeEqual } from "node:crypto";

import {
  ConfigurationError,
  InvalidRequestError,
  PayloadTooLargeError,
  SignatureError,
} from "./errors.js";

/** Default HMAC algorithm. */
export const DEFAULT_HMAC_ALGORITHM = "sha256";
/** Default signature header. */
export const DEFAULT_SIGNATURE_HEADER = "x-webhook-signature";
/** Default timestamp header. */
export const DEFAULT_TIMESTAMP_HEADER = "x-webhook-timestamp";
/** Default timestamp tolerance in seconds. */
export const DEFAULT_TIMESTAMP_TOLERANCE_SECONDS = 300;
/** Default maximum accepted body size in bytes. */
export const DEFAULT_MAX_BODY_BYTES = 1_048_576;
/** Default maximum replay-cache entries. */
export const DEFAULT_MAX_REPLAY_ENTRIES = 10_000;

const MAX_HEADER_COUNT = 100;
const MAX_HEADER_VALUE_LENGTH = 8192;

/** Headers accepted by the verifier. Names are matched case-insensitively. */
export type WebhookHeaders = Readonly<Record<string, string | readonly string[] | undefined>>;

/** Bounded replay protection store. */
export interface ReplayStore {
  has(key: string): boolean;
  add(key: string): void;
  delete?(key: string): boolean;
}

/** Options for {@link HmacVerifier}. */
export interface HmacVerifierOptions {
  readonly secret: string | Uint8Array;
  readonly algorithm?: string;
  readonly signatureHeader?: string;
  readonly timestampHeader?: string;
  readonly prefix?: string;
  readonly timestampToleranceSeconds?: number;
  readonly maxBodyBytes?: number;
  readonly maxReplayEntries?: number;
  readonly replayStore?: ReplayStore;
  readonly clock?: () => number;
}

/** A verified webhook request. */
export interface VerifiedWebhook {
  readonly body: string;
  readonly timestamp: number;
  readonly signature: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly replayKey: string;
}

/** Input for {@link computeSignature}. */
export interface SignatureInput {
  readonly secret: string | Uint8Array;
  readonly timestamp: string | number;
  readonly body: string;
  readonly algorithm?: string;
  readonly prefix?: string;
}

/** Bounded in-memory replay cache with oldest-entry eviction. */
export class ReplayCache implements ReplayStore {
  private readonly entries = new Map<string, true>();
  readonly maxEntries: number;

  constructor(maxEntries = DEFAULT_MAX_REPLAY_ENTRIES) {
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new ConfigurationError("maxReplayEntries must be a positive integer");
    }
    this.maxEntries = maxEntries;
  }

  get size(): number {
    return this.entries.size;
  }

  has(key: string): boolean {
    return this.entries.has(key);
  }

  add(key: string): void {
    if (this.entries.has(key)) {
      return;
    }
    if (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (!oldest.done) {
        this.entries.delete(oldest.value);
      }
    }
    this.entries.set(key, true);
  }

  delete(key: string): boolean {
    return this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }
}

/**
 * Verifies HMAC signatures over `${timestamp}.${body}`.
 *
 * Signatures are accepted only when the timestamp is within the configured
 * tolerance, the HMAC matches in constant time and the signature has not been
 * seen before.
 */
export class HmacVerifier {
  readonly algorithm: string;
  readonly signatureHeader: string;
  readonly timestampHeader: string;
  readonly prefix: string;
  readonly timestampToleranceSeconds: number;
  readonly maxBodyBytes: number;
  private readonly secret: Buffer;
  private readonly clock: () => number;
  private readonly replayStore: ReplayStore;

  constructor(options: HmacVerifierOptions) {
    if (typeof options !== "object" || options === null) {
      throw new ConfigurationError("verifier options are required");
    }
    const secret = toSecret(options.secret);
    const algorithm = options.algorithm ?? DEFAULT_HMAC_ALGORITHM;
    assertSupportedAlgorithm(algorithm, secret);
    const signatureHeader = normalizeHeaderName(
      options.signatureHeader ?? DEFAULT_SIGNATURE_HEADER,
    );
    const timestampHeader = normalizeHeaderName(
      options.timestampHeader ?? DEFAULT_TIMESTAMP_HEADER,
    );
    const prefix = options.prefix ?? `${algorithm}=`;
    if (typeof prefix !== "string" || prefix.length > 128) {
      throw new ConfigurationError("prefix must be a string of at most 128 characters");
    }
    const timestampToleranceSeconds =
      options.timestampToleranceSeconds ?? DEFAULT_TIMESTAMP_TOLERANCE_SECONDS;
    if (
      !Number.isInteger(timestampToleranceSeconds) ||
      timestampToleranceSeconds < 0 ||
      timestampToleranceSeconds > 86_400
    ) {
      throw new ConfigurationError(
        "timestampToleranceSeconds must be an integer between 0 and 86400",
      );
    }
    const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    if (!Number.isInteger(maxBodyBytes) || maxBodyBytes < 1 || maxBodyBytes > 100_000_000) {
      throw new ConfigurationError("maxBodyBytes must be an integer between 1 and 100000000");
    }
    const maxReplayEntries = options.maxReplayEntries ?? DEFAULT_MAX_REPLAY_ENTRIES;
    if (!Number.isInteger(maxReplayEntries) || maxReplayEntries < 1) {
      throw new ConfigurationError("maxReplayEntries must be a positive integer");
    }
    const clock = options.clock ?? Date.now;
    if (typeof clock !== "function") {
      throw new ConfigurationError("clock must be a function");
    }
    const replayStore = options.replayStore ?? new ReplayCache(maxReplayEntries);
    if (typeof replayStore.has !== "function" || typeof replayStore.add !== "function") {
      throw new ConfigurationError("replayStore must implement has() and add()");
    }
    this.secret = secret;
    this.algorithm = algorithm;
    this.signatureHeader = signatureHeader;
    this.timestampHeader = timestampHeader;
    this.prefix = prefix;
    this.timestampToleranceSeconds = timestampToleranceSeconds;
    this.maxBodyBytes = maxBodyBytes;
    this.clock = clock;
    this.replayStore = replayStore;
  }

  /** Verifies a request and records its replay key. */
  verify(input: { readonly headers: WebhookHeaders; readonly body: string }): VerifiedWebhook {
    if (
      typeof input !== "object" ||
      input === null ||
      typeof input.body !== "string" ||
      typeof input.headers !== "object" ||
      input.headers === null
    ) {
      throw new InvalidRequestError("headers and body are required");
    }
    const bodyBytes = Buffer.byteLength(input.body, "utf8");
    if (bodyBytes > this.maxBodyBytes) {
      throw new PayloadTooLargeError(`body exceeds maximum size of ${this.maxBodyBytes} bytes`);
    }
    const rawTimestamp = readHeader(input.headers, this.timestampHeader);
    if (rawTimestamp === undefined) {
      throw new SignatureError("missing_timestamp", "missing timestamp header");
    }
    if (!/^[0-9]{1,12}$/.test(rawTimestamp)) {
      throw new SignatureError("invalid_timestamp", "invalid timestamp header");
    }
    const timestamp = Number(rawTimestamp);
    const now = this.clock();
    if (typeof now !== "number" || !Number.isFinite(now)) {
      throw new ConfigurationError("clock must return a finite epoch millisecond value");
    }
    const nowSeconds = Math.floor(now / 1000);
    if (Math.abs(nowSeconds - timestamp) > this.timestampToleranceSeconds) {
      throw new SignatureError("timestamp_out_of_tolerance", "timestamp outside tolerance");
    }
    const rawSignature = readHeader(input.headers, this.signatureHeader);
    if (rawSignature === undefined) {
      throw new SignatureError("missing_signature", "missing signature header");
    }
    if (this.prefix.length > 0 && !rawSignature.startsWith(this.prefix)) {
      throw new SignatureError("signature_mismatch", "signature mismatch");
    }
    const encoded = rawSignature.slice(this.prefix.length);
    if (
      encoded.length === 0 ||
      encoded.length > 512 ||
      encoded.length % 2 !== 0 ||
      !/^[0-9a-fA-F]+$/.test(encoded)
    ) {
      throw new SignatureError("signature_mismatch", "signature mismatch");
    }
    const provided = Buffer.from(encoded, "hex");
    const expected = createHmac(this.algorithm, this.secret)
      .update(`${rawTimestamp}.${input.body}`, "utf8")
      .digest();
    if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
      throw new SignatureError("signature_mismatch", "signature mismatch");
    }
    const replayKey = `${rawTimestamp}.${encoded.toLowerCase()}`;
    if (this.replayStore.has(replayKey)) {
      throw new SignatureError("signature_replayed", "signature replayed");
    }
    this.replayStore.add(replayKey);
    return Object.freeze({
      body: input.body,
      timestamp,
      signature: encoded.toLowerCase(),
      headers: normalizeHeaders(input.headers),
      replayKey,
    });
  }

  /** Releases a previously recorded replay key, for example after a queue failure. */
  release(verified: VerifiedWebhook): void {
    if (this.replayStore.delete === undefined) {
      return;
    }
    this.replayStore.delete(verified.replayKey);
  }
}

/** Creates an {@link HmacVerifier}. */
export function createHmacVerifier(options: HmacVerifierOptions): HmacVerifier {
  return new HmacVerifier(options);
}

/** Computes a signature in the format expected by {@link HmacVerifier}. */
export function computeSignature(input: SignatureInput): string {
  const algorithm = input.algorithm ?? DEFAULT_HMAC_ALGORITHM;
  const secret = toSecret(input.secret);
  assertSupportedAlgorithm(algorithm, secret);
  const timestamp =
    typeof input.timestamp === "number" ? String(Math.trunc(input.timestamp)) : input.timestamp;
  if (!/^[0-9]{1,12}$/.test(timestamp)) {
    throw new ConfigurationError("timestamp must be Unix seconds");
  }
  if (typeof input.body !== "string") {
    throw new InvalidRequestError("body must be a string");
  }
  const prefix = input.prefix ?? `${algorithm}=`;
  const digest = createHmac(algorithm, secret)
    .update(`${timestamp}.${input.body}`, "utf8")
    .digest("hex");
  return `${prefix}${digest}`;
}

/** Normalizes headers to lower-case names and single string values. */
export function normalizeHeaders(headers: WebhookHeaders): Readonly<Record<string, string>> {
  const normalized: Record<string, string> = {};
  let count = 0;
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) {
      continue;
    }
    const name = key.trim().toLowerCase();
    if (name.length === 0 || name.length > 200) {
      continue;
    }
    const text = typeof value === "string" ? value : value.join(",");
    normalized[name] =
      text.length > MAX_HEADER_VALUE_LENGTH ? text.slice(0, MAX_HEADER_VALUE_LENGTH) : text;
    count += 1;
    if (count >= MAX_HEADER_COUNT) {
      break;
    }
  }
  return Object.freeze(normalized);
}

function toSecret(secret: string | Uint8Array): Buffer {
  if (typeof secret === "string") {
    if (secret.length === 0) {
      throw new ConfigurationError("secret must not be empty");
    }
    return Buffer.from(secret, "utf8");
  }
  if (!(secret instanceof Uint8Array) || secret.byteLength === 0) {
    throw new ConfigurationError("secret must not be empty");
  }
  return Buffer.from(secret);
}

function assertSupportedAlgorithm(algorithm: string, secret: Buffer): void {
  if (typeof algorithm !== "string" || algorithm.trim().length === 0 || algorithm.length > 64) {
    throw new ConfigurationError("algorithm must be a non-empty string");
  }
  try {
    createHmac(algorithm, secret);
  } catch {
    throw new ConfigurationError(`unsupported HMAC algorithm: ${algorithm.slice(0, 32)}`);
  }
}

function normalizeHeaderName(name: string): string {
  if (typeof name !== "string") {
    throw new ConfigurationError("header name must be a string");
  }
  const normalized = name.trim().toLowerCase();
  if (normalized.length === 0 || normalized.length > 200) {
    throw new ConfigurationError("header name must be 1-200 characters");
  }
  return normalized;
}

function readHeader(headers: WebhookHeaders, name: string): string | undefined {
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== target) {
      continue;
    }
    if (typeof value === "string") {
      const trimmed = value.trim();
      return trimmed.length === 0 ? undefined : trimmed;
    }
    if (value === undefined) {
      return undefined;
    }
    if (value.length !== 1) {
      return undefined;
    }
    const first = value[0];
    if (typeof first !== "string") {
      return undefined;
    }
    const trimmed = first.trim();
    return trimmed.length === 0 ? undefined : trimmed;
  }
  return undefined;
}
