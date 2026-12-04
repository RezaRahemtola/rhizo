import { describe, expect, it, vi } from "vitest";
import { HttpError } from "../../src/gateway/errors.js";
import { MODELS, type ModelSpec } from "../../src/gateway/models.js";
import { createQuoter } from "../../src/gateway/quote.js";

const flat = MODELS.find((m) => m.billing === "flat")!;
const metered = MODELS.find((m) => m.id === "anthropic/claude-haiku-4.5")!;
const body = (content = "hi") => ({ model: metered.id, messages: [{ role: "user", content }], max_tokens: 1024 });

describe("createQuoter", () => {
  it("prices flat models without probing", async () => {
    const probe = vi.fn();
    expect(await createQuoter({ probe })(body(), flat)).toBe(2000n);
    expect(probe).not.toHaveBeenCalled();
  });

  it("prices metered models at ceil(upstream max * 1.2)", async () => {
    const quote = createQuoter({ probe: async () => 6272n });
    expect(await quote(body(), metered)).toBe(7527n);
  });

  it("probes once per body within the TTL", async () => {
    let now = 0;
    const probe = vi.fn(async (_m: ModelSpec, b: { messages: Array<{ content?: unknown }> }) =>
      b.messages[0]!.content === "hi" ? 2000n : 3000n,
    );
    const quote = createQuoter({ probe, ttlMs: 1000, now: () => now });
    expect(await quote(body(), metered)).toBe(2400n);
    expect(await quote(body(), metered)).toBe(2400n);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(await quote(body("other"), metered)).toBe(3600n);
    expect(probe).toHaveBeenCalledTimes(2);
    now = 1001;
    await quote(body(), metered);
    expect(probe).toHaveBeenCalledTimes(3);
  });

  it("answers 503 when the probe fails, without caching the failure", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const probe = vi.fn().mockRejectedValueOnce(new Error("down")).mockResolvedValueOnce(2000n);
    const quote = createQuoter({ probe });
    const e = await quote(body(), metered).catch((x) => x);
    expect(e).toBeInstanceOf(HttpError);
    expect(e.status).toBe(503);
    expect(e.body.error.message).not.toContain("down");
    expect(await quote(body(), metered)).toBe(2400n);
    err.mockRestore();
  });
});
