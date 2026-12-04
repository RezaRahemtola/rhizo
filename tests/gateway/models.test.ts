import { describe, expect, it } from "vitest";
import { MODELS, findModel, servedMatches } from "../../src/gateway/models.js";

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
    const paid = MODELS.filter((m) => m.billing === "metered");
    expect(paid.length).toBeGreaterThanOrEqual(4);
    expect(new Set(paid.map((m) => m.upstream))).toEqual(new Set(["blockrun", "libertai"]));
    for (const m of paid) {
      expect(m.networks).toEqual(["mainnet"]);
      expect(m.inPrice).toBeGreaterThan(0);
      expect(m.outPrice).toBeGreaterThan(0);
      expect(m.supportedParameters).toContain("tools");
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

  it("finds by id and network", () => {
    expect(findModel("poolside/laguna-xs-2.1", "mainnet")?.name).toContain("Laguna");
    expect(findModel("nope", "testnet")).toBeUndefined();
  });
});
