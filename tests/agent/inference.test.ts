import { describe, expect, it } from "vitest";
import { gatewayInference } from "../../src/agent/inference.js";

const cfg = { blockrunApiBase: "https://b", libertaiApiBase: "https://l", agentKey: "0x01", baseRpcUrl: "https://r" } as any;

describe("gatewayInference", () => {
  it("pays the upstream with the probed ceiling and reports the settled cost", async () => {
    const seen: any[] = [];
    const complete = gatewayInference(cfg, "anthropic/claude-haiku-4.5", {
      probe: async () => 7000n,
      call: async (_c, model, body, opts) => {
        seen.push({ model: model.id, body, opts });
        return { status: 200, json: { choices: [] }, payment: { scheme: "exact", authorizedAtomic: 7000n, settledAtomic: 7000n, transaction: "0xt", payTo: "0xp" } };
      },
    });
    const out = await complete({ model: "x", messages: [{ role: "user", content: "hi" }], max_tokens: 512 });
    expect(seen[0].opts.maxPaymentAtomic).toBe(7000n);
    expect(seen[0].body.max_tokens).toBe(512);
    expect(out.spend).toEqual({ costAtomic: 7000n, tx: "0xt", payTo: "0xp" });
  });

  it("checks the probed ceiling before paying; a refusal makes no call", async () => {
    const ceilings: bigint[] = [];
    let called = false;
    const complete = gatewayInference(cfg, "anthropic/claude-haiku-4.5", {
      probe: async () => 7000n,
      beforePay: async (ceiling) => {
        ceilings.push(ceiling);
        throw new Error("reserve");
      },
      call: async () => {
        called = true;
        return { status: 200, json: { choices: [] } };
      },
    });
    await expect(complete({ model: "x", messages: [{ role: "user", content: "hi" }] })).rejects.toThrow("reserve");
    expect(ceilings).toEqual([7000n]);
    expect(called).toBe(false);
  });

  it("calls a free model without probing or paying and reports no spend", async () => {
    const seen: any[] = [];
    const complete = gatewayInference(cfg, "nvidia/nemotron-3-super-120b", {
      probe: async () => {
        throw new Error("no probe for free models");
      },
      call: async (_c, model, body, opts) => {
        seen.push({ model: model.id, opts });
        return { status: 200, json: { choices: [] } };
      },
    });
    const out = await complete({ model: "x", messages: [{ role: "user", content: "hi" }] });
    expect(seen[0].opts.maxPaymentAtomic).toBeUndefined();
    expect(out.spend).toBeUndefined();
  });

  it("passes the upstream Retry-After on a 429", async () => {
    const complete = gatewayInference(cfg, "nvidia/nemotron-3-super-120b", {
      call: async () => ({ status: 429, json: { error: { message: "Free model capacity exhausted" } }, retryAfterSec: 30 }),
    });
    const out = await complete({ model: "x", messages: [{ role: "user", content: "hi" }] });
    expect(out).toMatchObject({ status: 429, retryAfterSec: 30 });
  });

  it("rejects an unknown model", () => {
    expect(() => gatewayInference(cfg, "nope/nope")).toThrow();
  });
});
