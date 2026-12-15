import { describe, expect, it } from "vitest";

import { computeBackoffDelay, RelayError } from "../src/index.js";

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

describe("computeBackoffDelay", () => {
  it("applies exponential backoff and equal jitter", () => {
    expect(
      computeBackoffDelay(1, {
        baseDelayMs: 1000,
        maxDelayMs: 10_000,
        jitter: true,
        random: () => 0,
      }),
    ).toBe(500);
    expect(
      computeBackoffDelay(1, {
        baseDelayMs: 1000,
        maxDelayMs: 10_000,
        jitter: true,
        random: () => 0.5,
      }),
    ).toBe(750);
    expect(
      computeBackoffDelay(2, {
        baseDelayMs: 1000,
        maxDelayMs: 10_000,
        jitter: false,
      }),
    ).toBe(2000);
    expect(
      computeBackoffDelay(20, {
        baseDelayMs: 1000,
        maxDelayMs: 10_000,
        jitter: false,
      }),
    ).toBe(10_000);
    expect(computeBackoffDelay(1, { baseDelayMs: 1, maxDelayMs: 1 })).toBeGreaterThanOrEqual(1);
  });

  it("rejects invalid options", () => {
    expectCode(() => computeBackoffDelay(0), "invalid_configuration");
    expectCode(() => computeBackoffDelay(1, { baseDelayMs: 0 }), "invalid_configuration");
    expectCode(
      () => computeBackoffDelay(1, { baseDelayMs: 10, maxDelayMs: 5 }),
      "invalid_configuration",
    );
    expectCode(
      () => computeBackoffDelay(1, { baseDelayMs: 1, maxDelayMs: 1, random: () => 1 }),
      "invalid_configuration",
    );
    expectCode(
      () => computeBackoffDelay(1, { baseDelayMs: 1, maxDelayMs: 1, random: () => -0.1 }),
      "invalid_configuration",
    );
    expectCode(
      () =>
        computeBackoffDelay(1, {
          baseDelayMs: 1,
          maxDelayMs: 1,
          random: () => Number.NaN,
        }),
      "invalid_configuration",
    );
  });
});
