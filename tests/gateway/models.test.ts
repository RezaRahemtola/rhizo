import { describe, expect, it } from "vitest";
import { MODELS, findModel } from "../../src/gateway/models.js";

describe("models", () => {
  it("has the 8 free blockrun models, flat priced", () => {
    expect(MODELS).toHaveLength(8);
    for (const m of MODELS) {
      expect(m.upstream).toBe("blockrun");
      expect(m.billing).toBe("flat");
      expect(m.flatPriceAtomic).toBe(2000n);
      expect(m.upstreamId).toBe(m.id);
      expect(m.networks).toEqual(["testnet", "mainnet"]);
    }
  });

  it("finds by id and network", () => {
    expect(findModel("poolside/laguna-xs-2.1", "mainnet")?.name).toContain("Laguna");
    expect(findModel("nope", "testnet")).toBeUndefined();
  });
});
