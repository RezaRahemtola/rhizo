import { describe, expect, it, vi } from "vitest";
import { HttpError } from "../../src/gateway/errors.js";
import { MODELS, type ModelSpec } from "../../src/gateway/models.js";
import { createQuoter } from "../../src/gateway/quote.js";
import type { ChatBody, GatewayBody } from "../../src/gateway/pricing.js";

const flat = MODELS.find((m) => m.billing === "flat")!;
const metered = MODELS.find((m) => m.id === "anthropic/claude-haiku-4.5")!;
const body = (content = "hi") => ({ model: metered.id, messages: [{ role: "user", content }], max_tokens: 1024 });

describe("createQuoter", () => {
  it("prices flat models without probing", async () => {
    const probe = vi.fn();
    expect(await createQuoter({ probe })(body(), flat, "testnet")).toBe(3000n);
    expect(await createQuoter({ probe })(body(), flat, "mainnet")).toBe(3000n);
    expect(probe).not.toHaveBeenCalled();
  });

  it("prices metered models at max(ceil(upstream max * 1.2), upstream max + 0.003)", async () => {
    const quote = createQuoter({ probe: async () => 6272n });
    expect(await quote(body(), metered, "mainnet")).toBe(9272n);
    expect(await createQuoter({ probe: async () => 20000n })(body(), metered, "mainnet")).toBe(24000n);
  });

  it("probes once per body within the TTL", async () => {
    let now = 0;
    const probe = vi.fn(async (_m: ModelSpec, b: GatewayBody) => ((b as ChatBody).messages[0]!.content === "hi" ? 2000n : 3000n));
    const quote = createQuoter({ probe, ttlMs: 1000, now: () => now });
    expect(await quote(body(), metered, "mainnet")).toBe(5000n);
    expect(await quote(body(), metered, "mainnet")).toBe(5000n);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(await quote(body("other"), metered, "mainnet")).toBe(6000n);
    expect(probe).toHaveBeenCalledTimes(2);
    now = 1001;
    await quote(body(), metered, "mainnet");
    expect(probe).toHaveBeenCalledTimes(3);
  });

  it("answers 503 when the probe fails, without caching the failure", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const probe = vi.fn().mockRejectedValueOnce(new Error("down")).mockResolvedValueOnce(2000n);
    const quote = createQuoter({ probe });
    const e = await quote(body(), metered, "mainnet").catch((x) => x);
    expect(e).toBeInstanceOf(HttpError);
    expect(e.status).toBe(503);
    expect(e.body.error.message).not.toContain("down");
    expect(await quote(body(), metered, "mainnet")).toBe(5000n);
    err.mockRestore();
  });

  it("drops a cached quote on invalidate", async () => {
    const probe = vi.fn(async () => 2000n);
    const quote = createQuoter({ probe });
    await quote(body(), metered, "mainnet");
    quote.invalidate!(body(), metered);
    await quote(body(), metered, "mainnet");
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it("answers 429 without probing beyond the in-flight cap; cache hits still pass", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const probe = vi.fn(async () => {
      await gate;
      return 2000n;
    });
    const quote = createQuoter({ probe, maxInFlight: 1 });
    const first = quote(body("a"), metered, "mainnet");
    const e = await quote(body("b"), metered, "mainnet").catch((x) => x);
    expect(e).toBeInstanceOf(HttpError);
    expect(e.status).toBe(429);
    expect(probe).toHaveBeenCalledTimes(1);
    release();
    expect(await first).toBe(5000n);
    expect(await quote(body("a"), metered, "mainnet")).toBe(5000n);
    expect(await quote(body("b"), metered, "mainnet")).toBe(5000n);
  });
});
