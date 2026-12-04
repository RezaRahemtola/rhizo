import { describe, expect, it, vi } from "vitest";
import { syncPaidModels } from "../../src/gateway/catalog-sync.js";
import { MODELS, type ModelSpec } from "../../src/gateway/models.js";

const cfg = { blockrunApiBase: "https://br.test/api", libertaiApiBase: "https://lt.test" };
const copy = (): ModelSpec[] => MODELS.map((m) => ({ ...m }));

function lists(over: { lt?: Response; br?: Response } = {}) {
  return vi.fn(async (url: string | URL | Request) => {
    const u = String(url);
    if (u === "https://lt.test/v1/models") {
      return (
        over.lt ??
        Response.json({ data: [{ id: "glm-5.3-flash", pricing: { prompt: "0.0000002", completion: "0.0000006", input_cache_read: "0.00000004" } }] })
      );
    }
    if (u === "https://br.test/api/v1/models") {
      return over.br ?? Response.json({ data: [{ id: "anthropic/claude-haiku-4.5", available: true, pricing: { input: 1.1, output: 5.5, cache_read: 0.11 } }] });
    }
    return new Response("nope", { status: 404 });
  }) as unknown as typeof fetch;
}

describe("syncPaidModels", () => {
  it("converts LibertAI per-token strings and BlockRun per-1M numbers", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const models = copy();
    const out = await syncPaidModels(cfg, lists(), models);
    expect(out.every((m) => m.billing === "metered")).toBe(true);
    const glm = models.find((m) => m.upstreamId === "glm-5.3-flash")!;
    expect(glm).toMatchObject({ inPrice: 2e-7, outPrice: 6e-7, cachedPrice: 4e-8 });
    const haiku = models.find((m) => m.id === "anthropic/claude-haiku-4.5")!;
    expect(haiku.inPrice).toBeCloseTo(1.1e-6, 15);
    expect(haiku.outPrice).toBeCloseTo(5.5e-6, 15);
    expect(haiku.cachedPrice).toBeCloseTo(1.1e-7, 15);
    expect(models.filter((m) => m.billing === "flat")).toEqual(MODELS.filter((m) => m.billing === "flat"));
  });

  it("keeps previous prices when an upstream list fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const models = copy();
    const before = models.find((m) => m.upstreamId === "glm-5.3-flash")!.inPrice;
    await syncPaidModels(cfg, lists({ lt: new Response("down", { status: 500 }) }), models);
    expect(models.find((m) => m.upstreamId === "glm-5.3-flash")!.inPrice).toBe(before);
    expect(models.find((m) => m.id === "anthropic/claude-haiku-4.5")!.outPrice).toBeCloseTo(5.5e-6, 15);
    expect(err).toHaveBeenCalled();
  });
});
