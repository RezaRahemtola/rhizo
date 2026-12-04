import { describe, expect, it } from "vitest";
import { HttpError } from "../../src/gateway/errors.js";
import { MODELS, type ModelSpec } from "../../src/gateway/models.js";
import {
  chargeAtomic,
  failureAmounts,
  markupAtomic,
  maxUpstreamFor,
  normalizeBody,
  usageCostAtomic,
  priceAtomic,
  quoteAtomic,
  settleAmounts,
} from "../../src/gateway/pricing.js";
import { toOpenRouterModel } from "../../src/gateway/models.js";

const id = "nvidia/nemotron-3-super-120b";
const msgs = [{ role: "user", content: "hi" }];
const metered: ModelSpec = {
  id: "test/metered",
  name: "Metered",
  upstream: "libertai",
  upstreamId: "metered",
  billing: "metered",
  inPrice: 1.5e-7,
  outPrice: 5e-7,
  contextLength: 32768,
  maxOutput: 8192,
  networks: ["testnet"],
  inputModalities: ["text"],
  supportedParameters: ["max_tokens"],
  description: "Test model.",
};

function status(fn: () => unknown): number | undefined {
  try {
    fn();
  } catch (e) {
    return e instanceof HttpError ? e.status : -1;
  }
  return undefined;
}

describe("normalizeBody", () => {
  it("defaults max_tokens to 2048", () => {
    expect(normalizeBody({ model: id, messages: msgs }, "testnet").body.max_tokens).toBe(2048);
  });
  it("floors at 1024 and caps at 4096", () => {
    expect(normalizeBody({ model: id, messages: msgs, max_tokens: 100 }, "testnet").body.max_tokens).toBe(1024);
    expect(normalizeBody({ model: id, messages: msgs, max_tokens: 99999 }, "testnet").body.max_tokens).toBe(4096);
  });
  it("for max_tokens-billed models, sends 4096 when omitted and keeps the customer's value up to maxOutput", () => {
    const gpt = "openai/gpt-6.2-sol";
    const gemini = MODELS.find((m) => m.id === "google/gemini-3.1-pro")!;
    expect(normalizeBody({ model: gpt, messages: msgs }, "mainnet").body.max_tokens).toBe(4096);
    expect(normalizeBody({ model: gpt, messages: msgs, max_tokens: 16 }, "mainnet").body.max_tokens).toBe(16);
    expect(normalizeBody({ model: gpt, messages: msgs, max_tokens: 20000 }, "mainnet").body.max_tokens).toBe(20000);
    expect(normalizeBody({ model: gemini.id, messages: msgs, max_tokens: 999999 }, "mainnet").body.max_tokens).toBe(gemini.maxOutput);
    const small = { ...gemini, id: "test/small-out", maxOutput: 1000 };
    MODELS.push(small);
    try {
      expect(normalizeBody({ model: small.id, messages: msgs }, "mainnet").body.max_tokens).toBe(1000);
    } finally {
      MODELS.splice(MODELS.indexOf(small), 1);
    }
  });
  it("rejects tools and tool_choice for models without tool support, accepts them otherwise", () => {
    const base = MODELS.find((m) => m.supportedParameters.includes("tools"))!;
    const noTools = { ...base, id: "test/no-tools", supportedParameters: ["max_tokens"] };
    MODELS.push(noTools);
    try {
      const tools = [{ type: "function", function: { name: "f", parameters: { type: "object" } } }];
      expect(() => normalizeBody({ model: noTools.id, messages: msgs, tools }, "mainnet")).toThrow(/does not support tool calling/);
      expect(() => normalizeBody({ model: noTools.id, messages: msgs, tool_choice: "auto" }, "mainnet")).toThrow(HttpError);
      expect(normalizeBody({ model: noTools.id, messages: msgs }, "mainnet").body.tools).toBeUndefined();
      expect(normalizeBody({ model: base.id, messages: msgs, tools }, "mainnet").body.tools).toEqual(tools);
    } finally {
      MODELS.splice(MODELS.indexOf(noTools), 1);
    }
  });
  it("passes other fields through", () => {
    const { body } = normalizeBody({ model: id, messages: msgs, temperature: 0.3 }, "testnet");
    expect(body.temperature).toBe(0.3);
  });
  it("rejects unknown model, missing messages, streaming", () => {
    expect(status(() => normalizeBody({ model: "nope", messages: msgs }, "testnet"))).toBe(400);
    expect(status(() => normalizeBody({ model: id }, "testnet"))).toBe(400);
    expect(status(() => normalizeBody("x", "testnet"))).toBe(400);
    expect(() => normalizeBody({ model: id, messages: msgs, stream: true }, "testnet")).toThrow("streaming not supported yet");
    expect(status(() => normalizeBody({ model: id, messages: msgs, stream: true }, "testnet"))).toBe(400);
  });
  it("rejects image parts for a text-only model before payment", () => {
    const content = [{ type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }];
    expect(status(() => normalizeBody({ model: "poolside/laguna-xs-2.1", messages: [{ role: "user", content }] }, "testnet"))).toBe(400);
    expect(status(() => normalizeBody({ model: id, messages: [{ role: "user", content }] }, "testnet"))).toBeUndefined();
  });
  it("allows text-only content arrays for a text-only model", () => {
    const content = [{ type: "text", text: "hi" }];
    expect(status(() => normalizeBody({ model: "poolside/laguna-xs-2.1", messages: [{ role: "user", content }] }, "testnet"))).toBeUndefined();
  });
  it("rejects model not enabled on network", () => {
    MODELS.push({ ...metered, id: "test/only-testnet" });
    try {
      expect(status(() => normalizeBody({ model: "test/only-testnet", messages: msgs }, "mainnet"))).toBe(400);
    } finally {
      MODELS.pop();
    }
  });
  it("error body is invalid_request_error", () => {
    try {
      normalizeBody({ model: "nope", messages: msgs }, "testnet");
    } catch (e) {
      expect((e as HttpError).body.error.type).toBe("invalid_request_error");
    }
  });
});

describe("pricing", () => {
  it("flat price is per network and ignores the body", () => {
    const { body, model } = normalizeBody({ model: id, messages: msgs }, "testnet");
    expect(quoteAtomic(body, model, "testnet")).toBe(3000n);
    expect(quoteAtomic(body, model, "mainnet")).toBe(3000n);
    expect(chargeAtomic({ prompt_tokens: 1e6, completion_tokens: 1e6 }, model, "mainnet")).toBe(3000n);
  });
  it("price(c) = max(ceil(c * 1.2), c + 3000)", () => {
    expect(markupAtomic(6272n)).toBe(7527n);
    expect(priceAtomic(0n)).toBe(3000n);
    expect(priceAtomic(2000n)).toBe(5000n);
    expect(priceAtomic(6272n)).toBe(9272n);
    expect(priceAtomic(15000n)).toBe(18000n);
    expect(priceAtomic(15001n)).toBe(18002n);
    expect(priceAtomic(20000n)).toBe(24000n);
  });
  it("the ceiling keeps price(auth) within paid", () => {
    expect(maxUpstreamFor(9272n)).toBe(6272n);
    expect(maxUpstreamFor(24000n)).toBe(20000n);
    expect(maxUpstreamFor(2999n)).toBe(0n);
    for (const up of [0n, 1n, 999n, 2000n, 2264n, 6272n, 11257n, 15000n, 15001n, 50000n]) {
      const paid = priceAtomic(up);
      expect(maxUpstreamFor(paid)).toBeGreaterThanOrEqual(up);
      expect(priceAtomic(maxUpstreamFor(paid))).toBeLessThanOrEqual(paid);
    }
  });
  it("charge is price(actual) capped at paid, refund is the rest", () => {
    expect(settleAmounts(13517n, 2000n)).toEqual({ chargeAtomic: 5000n, refundAtomic: 8517n });
    expect(settleAmounts(9272n, 6272n)).toEqual({ chargeAtomic: 9272n, refundAtomic: 0n });
    expect(settleAmounts(9272n, 9000n)).toEqual({ chargeAtomic: 9272n, refundAtomic: 0n });
    expect(settleAmounts(8000n, 5000n)).toEqual({ chargeAtomic: 8000n, refundAtomic: 0n });
  });
  it("a failed call keeps the fixed fee, capped at paid", () => {
    expect(failureAmounts(9272n)).toEqual({ chargeAtomic: 3000n, refundAtomic: 6272n });
    expect(failureAmounts(3000n)).toEqual({ chargeAtomic: 3000n, refundAtomic: 0n });
    expect(failureAmounts(2000n)).toEqual({ chargeAtomic: 2000n, refundAtomic: 0n });
  });
  it("metered charge applies the floor and the price formula", () => {
    expect(chargeAtomic({ prompt_tokens: 1000, completion_tokens: 1000 }, metered, "mainnet")).toBe(8000n);
    expect(chargeAtomic({ prompt_tokens: 100000, completion_tokens: 100000 }, metered, "mainnet")).toBe(78000n);
  });
  it("treats NaN and negative usage as 0, floor still applies", () => {
    expect(chargeAtomic({ prompt_tokens: Number.NaN, completion_tokens: -5 }, metered, "mainnet")).toBe(8000n);
    expect(chargeAtomic({ prompt_tokens: 100000, completion_tokens: Number.NaN }, metered, "mainnet")).toBe(18000n);
    expect(chargeAtomic({} as never, metered, "mainnet")).toBe(8000n);
    expect(
      chargeAtomic({ prompt_tokens: 100000, completion_tokens: 0, prompt_tokens_details: { cached_tokens: -1 } }, metered, "mainnet"),
    ).toBe(18000n);
  });
  it("usage cost follows the LibertAI formula, floor $0.005, capped at the authorization", () => {
    expect(usageCostAtomic({ prompt_tokens: 100, completion_tokens: 10 }, metered, 20000n)).toBe(5000n);
    expect(usageCostAtomic({ prompt_tokens: 100000, completion_tokens: 100000 }, metered, 100000n)).toBe(65000n);
    expect(usageCostAtomic({ prompt_tokens: 100000, completion_tokens: 100000 }, metered, 30000n)).toBe(30000n);
  });
  it("cached tokens use cachedPrice", () => {
    const m = { ...metered, cachedPrice: 0 };
    const full = chargeAtomic({ prompt_tokens: 100000, completion_tokens: 0 }, m, "mainnet");
    const cached = chargeAtomic(
      { prompt_tokens: 100000, completion_tokens: 0, prompt_tokens_details: { cached_tokens: 100000 } },
      m,
      "mainnet",
    );
    expect(full).toBe(18000n);
    expect(cached).toBe(8000n);
  });
  it("metered catalog quote is at least the floor priced", () => {
    const body = { model: metered.id, messages: msgs, max_tokens: 1024 };
    expect(quoteAtomic(body, metered, "mainnet")).toBe(8000n);
  });
});

describe("toOpenRouterModel", () => {
  it("flat", () => {
    const o = toOpenRouterModel(MODELS[0]!) as any;
    expect(o.id).toBe(MODELS[0]!.id);
    expect(o.object).toBe("model");
    expect(o.context_length).toBe(MODELS[0]!.contextLength);
    expect(o.pricing.request).toBe("0.003");
    expect(o.rhizo.request_by_network).toEqual({ testnet: "0.003", mainnet: "0.003" });
    expect((toOpenRouterModel(MODELS[0]!, ["testnet"]) as any).pricing.request).toBe("0.003");
    expect(typeof o.description).toBe("string");
    expect(o.architecture).toEqual({
      modality: "text+image->text",
      input_modalities: ["text", "image"],
      output_modalities: ["text"],
    });
    expect(o.supported_parameters).toContain("reasoning");
    expect(o.rhizo.slow).toBeUndefined();
  });
  it("text-only and slow", () => {
    const o = toOpenRouterModel(MODELS.find((m) => m.slow)!) as any;
    expect(o.architecture.modality).toBe("text->text");
    expect(o.rhizo.slow).toBe(true);
  });
  it("metered", () => {
    const o = toOpenRouterModel(metered) as any;
    expect(o.pricing.prompt).toBe("0.00000018");
    expect(o.pricing.completion).toBe("0.0000006");
    expect(o.rhizo).toMatchObject({ min_fee: "0.003", networks: ["testnet"] });
  });
});
