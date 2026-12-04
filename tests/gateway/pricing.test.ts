import { describe, expect, it } from "vitest";
import { HttpError } from "../../src/gateway/errors.js";
import { MODELS, type ModelSpec } from "../../src/gateway/models.js";
import {
  chargeAtomic,
  markupAtomic,
  maxUpstreamFor,
  normalizeBody,
  usageCostAtomic,
  quoteAtomic,
  refundAtomic,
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
  it("flat quote ignores body", () => {
    const { body, model } = normalizeBody({ model: id, messages: msgs }, "testnet");
    expect(quoteAtomic(body, model)).toBe(2000n);
    expect(chargeAtomic({ prompt_tokens: 1e6, completion_tokens: 1e6 }, model)).toBe(2000n);
  });
  it("metered charge applies floor and markup", () => {
    expect(chargeAtomic({ prompt_tokens: 1000, completion_tokens: 1000 }, metered)).toBe(6000n);
    expect(chargeAtomic({ prompt_tokens: 100000, completion_tokens: 100000 }, metered)).toBe(78000n);
  });
  it("treats NaN and negative usage as 0, floor still applies", () => {
    expect(chargeAtomic({ prompt_tokens: Number.NaN, completion_tokens: -5 }, metered)).toBe(6000n);
    expect(chargeAtomic({ prompt_tokens: 100000, completion_tokens: Number.NaN }, metered)).toBe(18000n);
    expect(chargeAtomic({} as never, metered)).toBe(6000n);
    expect(
      chargeAtomic({ prompt_tokens: 100000, completion_tokens: 0, prompt_tokens_details: { cached_tokens: -1 } }, metered),
    ).toBe(18000n);
  });
  it("markup is ceil(x * 1.2) and the upstream ceiling stays covered", () => {
    expect(markupAtomic(5000n)).toBe(6000n);
    expect(markupAtomic(6272n)).toBe(7527n);
    expect(maxUpstreamFor(7527n)).toBe(6272n);
    for (const up of [1n, 999n, 2000n, 2264n, 6272n, 11257n]) expect(maxUpstreamFor(markupAtomic(up))).toBeGreaterThanOrEqual(up);
  });
  it("usage cost follows the LibertAI formula, floor $0.005, capped at the authorization", () => {
    expect(usageCostAtomic({ prompt_tokens: 100, completion_tokens: 10 }, metered, 20000n)).toBe(5000n);
    expect(usageCostAtomic({ prompt_tokens: 100000, completion_tokens: 100000 }, metered, 100000n)).toBe(65000n);
    expect(usageCostAtomic({ prompt_tokens: 100000, completion_tokens: 100000 }, metered, 30000n)).toBe(30000n);
  });
  it("cached tokens use cachedPrice", () => {
    const m = { ...metered, cachedPrice: 0 };
    const full = chargeAtomic({ prompt_tokens: 100000, completion_tokens: 0 }, m);
    const cached = chargeAtomic(
      { prompt_tokens: 100000, completion_tokens: 0, prompt_tokens_details: { cached_tokens: 100000 } },
      m,
    );
    expect(full).toBe(18000n);
    expect(cached).toBe(6000n);
  });
  it("metered quote is at least the floor with markup", () => {
    const body = { model: metered.id, messages: msgs, max_tokens: 1024 };
    expect(quoteAtomic(body, metered)).toBe(6000n);
  });
  it("refund", () => {
    expect(refundAtomic(20000n, 5750n, 1000n)).toBe(13250n);
    expect(refundAtomic(6000n, 5750n, 1000n)).toBe(0n);
  });
});

describe("toOpenRouterModel", () => {
  it("flat", () => {
    const o = toOpenRouterModel(MODELS[0]!) as any;
    expect(o.id).toBe(MODELS[0]!.id);
    expect(o.object).toBe("model");
    expect(o.context_length).toBe(MODELS[0]!.contextLength);
    expect(o.pricing.request).toBe("0.002");
    expect(typeof o.description).toBe("string");
    expect(o.architecture).toEqual({
      modality: "text+image->text",
      input_modalities: ["text", "image"],
      output_modalities: ["text"],
    });
    expect(o.supported_parameters).toContain("reasoning");
    expect(o.rhizo).toBeUndefined();
  });
  it("text-only and slow", () => {
    const o = toOpenRouterModel(MODELS.find((m) => m.slow)!) as any;
    expect(o.architecture.modality).toBe("text->text");
    expect(o.rhizo).toEqual({ slow: true });
  });
  it("metered", () => {
    const o = toOpenRouterModel(metered) as any;
    expect(o.pricing.prompt).toBe("0.00000018");
    expect(o.pricing.completion).toBe("0.0000006");
    expect(typeof o.pricing.completion).toBe("string");
  });
});
