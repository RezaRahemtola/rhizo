import { describe, expect, it } from "vitest";
import {
  billingOf,
  featuredModels,
  filterModels,
  providerLabel,
  providerOf,
  sortModels,
  typeOf,
  type ModelLike,
} from "../../web/src/lib/model-filter.js";

const flat = (id: string, name: string, ctx: number): ModelLike => ({
  id,
  name,
  context_length: ctx,
  supported_parameters: ["tools", "reasoning"],
  architecture: { input_modalities: ["text", "image"] },
  rhizo: { networks: ["testnet", "mainnet"] },
  pricing: { request: "0.003" },
});
const metered = (id: string, name: string, ctx: number, inP: string, outP: string, billing: "usage" | "max_tokens"): ModelLike => ({
  id,
  name,
  context_length: ctx,
  supported_parameters: ["tools"],
  architecture: { input_modalities: ["text"] },
  rhizo: { networks: ["mainnet"], upstream_billing: billing },
  pricing: { prompt: inP, completion: outP },
});

const MODELS = [
  flat("nvidia/nemotron", "Nemotron", 131072),
  metered("anthropic/claude-opus", "Claude Opus", 1_000_000, "0.0000048", "0.000024", "usage"),
  metered("openai/gpt-sol", "GPT Sol", 1_050_000, "0.0000024", "0.000012", "max_tokens"),
  metered("deepseek/flash", "DeepSeek Flash", 1_048_576, "0.000000168", "0.000000336", "usage"),
];

describe("model filters", () => {
  it("derives provider and billing kind", () => {
    expect(providerOf("anthropic/claude-opus")).toBe("anthropic");
    expect(providerLabel("xai")).toBe("xAI");
    expect(providerLabel("acme")).toBe("Acme");
    expect(MODELS.map(billingOf)).toEqual(["free", "usage", "max_tokens", "usage"]);
  });

  it("filters by network, query, provider, capabilities and billing", () => {
    const ids = (f: Parameters<typeof filterModels>[1]) => filterModels(MODELS, f).map((m) => m.id);
    expect(ids({ env: "testnet" })).toEqual(["nvidia/nemotron"]);
    expect(ids({ env: "mainnet", query: "  SOL " })).toEqual(["openai/gpt-sol"]);
    expect(ids({ env: "mainnet", query: "deepseek/" })).toEqual(["deepseek/flash"]);
    expect(ids({ env: "mainnet", providers: ["anthropic", "openai"] })).toEqual(["anthropic/claude-opus", "openai/gpt-sol"]);
    expect(ids({ env: "mainnet", capabilities: ["vision", "reasoning"] })).toEqual(["nvidia/nemotron"]);
    expect(ids({ env: "mainnet", billing: ["max_tokens", "free"] })).toEqual(["nvidia/nemotron", "openai/gpt-sol"]);
    expect(ids({ env: "mainnet", providers: [], capabilities: [], billing: [] })).toHaveLength(4);
  });

  it("sorts by price with flat models first, and by context", () => {
    expect(sortModels(MODELS, "price", "asc").map((m) => m.name)).toEqual(["Nemotron", "DeepSeek Flash", "GPT Sol", "Claude Opus"]);
    expect(sortModels(MODELS, "context", "desc").map((m) => m.name)[0]).toBe("GPT Sol");
    expect(sortModels(MODELS, "name", "asc").map((m) => m.name)[0]).toBe("Claude Opus");
  });

  it("keeps featured order and tops up from the network", () => {
    const ids = ["openai/gpt-sol", "missing/model", "nvidia/nemotron"];
    expect(featuredModels(MODELS, "mainnet", ids, 3).map((m) => m.id)).toEqual(["openai/gpt-sol", "nvidia/nemotron", "anthropic/claude-opus"]);
    expect(featuredModels(MODELS, "testnet", ids, 6).map((m) => m.id)).toEqual(["nvidia/nemotron"]);
  });

  it("filters by type, keeps image models out of the featured picks and ranks them per image", () => {
    const image = (id: string, perImage: string): ModelLike => ({
      id,
      name: id,
      context_length: 0,
      architecture: { input_modalities: ["text"], output_modalities: ["image"] },
      rhizo: { networks: ["mainnet"] },
      pricing: { per_image: perImage },
    });
    const all = [...MODELS, image("zai/cogview-4", "0.0192"), image("openai/gpt-image-1", "0.0252")];
    expect(all.map(typeOf)).toEqual(["chat", "chat", "chat", "chat", "image", "image"]);
    expect(billingOf(all[4]!)).toBe("per_image");
    const ids = (types: Array<"chat" | "image">) => filterModels(all, { env: "mainnet", types }).map((m) => m.id);
    expect(ids(["image"])).toEqual(["zai/cogview-4", "openai/gpt-image-1"]);
    expect(ids(["chat"])).toHaveLength(4);
    expect(ids([])).toHaveLength(6);
    expect(sortModels(filterModels(all, { env: "mainnet", types: ["image"] }), "price", "desc").map((m) => m.id)).toEqual(["openai/gpt-image-1", "zai/cogview-4"]);
    expect(featuredModels(all, "mainnet", ["zai/cogview-4"], 6).every((m) => typeOf(m) === "chat")).toBe(true);
  });

  it("types audio-output models as speech, priced per 1k characters", () => {
    const speech = (id: string, per1k: string): ModelLike => ({
      id,
      name: id,
      context_length: 0,
      architecture: { input_modalities: ["text"], output_modalities: ["audio"] },
      rhizo: { networks: ["mainnet"] },
      pricing: { per_1k_chars: per1k },
    });
    const all = [...MODELS, speech("elevenlabs/v3", "0.0972"), speech("elevenlabs/flash-v2.5", "0.0492")];
    expect(all.slice(-2).map(typeOf)).toEqual(["speech", "speech"]);
    expect(billingOf(all.at(-1)!)).toBe("per_char");
    expect(providerLabel("elevenlabs")).toBe("ElevenLabs");
    const sorted = sortModels(filterModels(all, { env: "mainnet", types: ["speech"] }), "price", "asc").map((m) => m.id);
    expect(sorted).toEqual(["elevenlabs/flash-v2.5", "elevenlabs/v3"]);
    expect(featuredModels(all, "mainnet", ["elevenlabs/v3"], 6).every((m) => typeOf(m) === "chat")).toBe(true);
  });
});
