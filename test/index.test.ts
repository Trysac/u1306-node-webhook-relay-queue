import { describe, expect, it } from "vitest";

import * as api from "../src/index.js";

describe("public API", () => {
  it("exports the webhook relay building blocks", () => {
    expect(typeof api.HmacVerifier).toBe("function");
    expect(typeof api.InMemoryQueue).toBe("function");
    expect(typeof api.WebhookRelay).toBe("function");
    expect(typeof api.RelayWorker).toBe("function");
    expect(typeof api.computeSignature).toBe("function");
    expect(typeof api.reprocessDeadLetters).toBe("function");
    expect(typeof api.createRedisQueue).toBe("function");
    expect(typeof api.createRedisQueueFromUrl).toBe("function");
  });
});
