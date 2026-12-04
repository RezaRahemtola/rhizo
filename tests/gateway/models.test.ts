import { describe, expect, it } from "vitest";
import { MAX_IMAGES, MODELS, findModel, imageCostAtomic, kindOf, servedMatches, toOpenRouterModel } from "../../src/gateway/models.js";

describe("models", () => {
  it("has the 4 free blockrun models, flat priced", () => {
    const free = MODELS.filter((m) => m.billing === "flat");
    expect(free).toHaveLength(4);
    for (const m of free) {
      expect(m.upstream).toBe("blockrun");
      expect(m.billing).toBe("flat");
      expect(m.networks).toContain("mainnet");
      expect(m.upstreamId).toBe(m.id);
      expect(m.networks).toEqual(["testnet", "mainnet"]);
    }
  });

  it("offers paid models on mainnet only, metered, from BlockRun and LibertAI", () => {
    const paid = MODELS.filter((m) => m.billing === "metered" && kindOf(m) === "chat");
    expect(paid.length).toBeGreaterThanOrEqual(4);
    expect(new Set(paid.map((m) => m.upstream))).toEqual(new Set(["blockrun", "libertai"]));
    for (const m of paid) {
      expect(m.networks).toEqual(["mainnet"]);
      expect(m.inPrice).toBeGreaterThan(0);
      expect(m.outPrice).toBeGreaterThan(0);
    }
    expect(findModel("anthropic/claude-haiku-4.5", "testnet")).toBeUndefined();
  });

  it("accepts the upstream's served aliases", () => {
    const haiku = findModel("anthropic/claude-haiku-4.5", "mainnet")!;
    expect(servedMatches(haiku, "anthropic/claude-haiku-4.5")).toBe(true);
    expect(servedMatches(haiku, "claude-haiku-4-5-20251001")).toBe(true);
    expect(servedMatches(haiku, "claude-sonnet-4-5")).toBe(false);
    const glm = findModel("zai/glm-5.3-flash", "mainnet")!;
    expect(servedMatches(glm, "glm-5.3-flash")).toBe(true);
    expect(servedMatches(glm, "glm-5.3")).toBe(false);
  });

  it("has unique ids and BlockRun paid ids equal to the upstream id", () => {
    expect(new Set(MODELS.map((m) => m.id)).size).toBe(MODELS.length);
    for (const m of MODELS.filter((x) => x.upstream === "blockrun")) {
      expect(m.upstreamId).toBe(m.id);
      expect(servedMatches(m, m.upstreamId)).toBe(true);
      for (const p of m.servedPrefixes ?? []) {
        expect(servedMatches(m, p)).toBe(true);
        expect(servedMatches(m, `${p}-20260101`)).toBe(true);
      }
    }
  });

  it("keeps every metered model priced, with a known upstream billing", () => {
    for (const m of MODELS.filter((x) => x.billing === "metered" && kindOf(x) === "chat")) {
      expect(["usage", "max_tokens"]).toContain(m.upstreamBilling);
      expect(m.maxOutput).toBeGreaterThan(0);
      expect(m.contextLength).toBeGreaterThanOrEqual(m.maxOutput);
      expect(m.description.length).toBeGreaterThan(0);
    }
    expect(findModel("anthropic/claude-opus-5", "mainnet")?.upstreamBilling).toBe("usage");
    expect(findModel("openai/gpt-6.2-astra", "mainnet")?.upstreamBilling).toBe("max_tokens");
  });

  it("does not accept a sibling model as a served alias", () => {
    const fable5 = findModel("anthropic/claude-fable-5", "mainnet")!;
    expect(servedMatches(fable5, "claude-fable-5")).toBe(true);
    expect(servedMatches(fable5, "claude-fable-5-1")).toBe(false);
    expect(servedMatches(fable5, "claude-fable-5-2")).toBe(false);
    const opus45 = findModel("anthropic/claude-opus-4.5", "mainnet")!;
    expect(servedMatches(opus45, "claude-opus-4-5-20251101")).toBe(true);
    const gpt51 = findModel("openai/gpt-5.1", "mainnet")!;
    expect(servedMatches(gpt51, "gpt-5.1-2025-11-13")).toBe(true);
    expect(servedMatches(gpt51, "gpt-5.1-codex")).toBe(false);
    expect(servedMatches(findModel("openai/o3", "mainnet")!, "o3-mini")).toBe(false);
  });

  it("finds by id and network", () => {
    expect(findModel("poolside/laguna-xs-2.1", "mainnet")?.name).toContain("Laguna");
    expect(findModel("nope", "testnet")).toBeUndefined();
  });

  it("lists image models as paid, mainnet only, priced per image with a default size", () => {
    const images = MODELS.filter((m) => kindOf(m) === "image");
    expect(images.length).toBeGreaterThanOrEqual(17);
    for (const m of images) {
      expect(m.billing).toBe("metered");
      expect(m.networks).toEqual(["mainnet"]);
      expect(m.image!.sizes[m.image!.defaultSize]).toBeGreaterThan(0);
      expect(m.image!.formats.length).toBeGreaterThan(0);
      expect(m.upstreamBilling).toBeUndefined();
    }
    for (const m of MODELS.filter((x) => kindOf(x) === "chat")) expect(m.image).toBeUndefined();
  });

  it("costs images like the upstream 402: n times the size price plus the request fee", () => {
    const gpt = findModel("openai/gpt-image-1", "mainnet")!.image!;
    expect(imageCostAtomic(gpt, "1024x1024", 1)).toBe(21000n);
    expect(imageCostAtomic(gpt, "1024x1024", 2)).toBe(41000n);
    expect(imageCostAtomic(gpt, "1536x1024", 1)).toBe(41000n);
    expect(imageCostAtomic(findModel("alibaba/z-image-turbo", "mainnet")!.image!, "1024x1024", 4)).toBe(20000n);
  });

  it("lists image models with image output modalities and per-image prices", () => {
    const m = toOpenRouterModel(findModel("zai/cogview-4", "mainnet")!) as any;
    expect(m.architecture).toEqual({ modality: "text->image", input_modalities: ["text"], output_modalities: ["image"] });
    // price(16000) = max(19200, 19000)
    expect(m.pricing).toEqual({ per_image: "0.0192" });
    expect(m.rhizo).toMatchObject({ kind: "image", networks: ["mainnet"], default_size: "1024x1024", max_n: MAX_IMAGES, response_formats: ["url", "b64_json"] });
    expect(m.rhizo.price_by_size["512x512"]).toBe("0.0192");
    // price(21000) = max(25200, 24000)
    expect(m.rhizo.price_by_size["1440x1440"]).toBe("0.0252");
    const chat = toOpenRouterModel(findModel("anthropic/claude-haiku-4.5", "mainnet")!) as any;
    expect(chat.rhizo.kind).toBe("chat");
    expect(chat.architecture.output_modalities).toEqual(["text"]);
  });
});
