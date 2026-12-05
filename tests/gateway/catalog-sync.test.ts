import { describe, expect, it, vi } from "vitest";
import { syncAvailability, syncImageModels, syncPaidModels, syncSpeechModels } from "../../src/gateway/catalog-sync.js";
import { MODELS, SPEECH_MODELS, type ModelSpec } from "../../src/gateway/models.js";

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

describe("delisting", () => {
  const haiku = "anthropic/claude-haiku-4.5";
  const onlyLibertai = Response.json({ data: [{ id: "glm-5.3-flash", pricing: { prompt: "0.0000002", completion: "0.0000006" } }] });

  it("marks chat models the upstream omits, clears the mark when listed again, keeps it on a failed read", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const models = copy();
    const get = () => models.find((m) => m.id === haiku)!;
    await syncPaidModels(cfg, lists({ br: Response.json({ data: [{ id: "other/model", pricing: { input: 1, output: 2 } }] }) }), models);
    expect(get().delisted).toBe(true);
    expect(models.find((m) => m.upstreamId === "glm-5.3-flash")!.delisted).toBe(false);
    await syncPaidModels(cfg, lists({ br: new Response("down", { status: 500 }) }), models);
    expect(get().delisted).toBe(true);
    await syncPaidModels(cfg, lists(), models);
    expect(get().delisted).toBe(false);
    await syncPaidModels(cfg, lists({ lt: onlyLibertai, br: new Response("down", { status: 500 }) }), models);
    expect(get().delisted).toBe(false);
  });

  it("treats an empty list as a failed read and leaves the flags unchanged", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const models = copy();
    await syncPaidModels(cfg, lists({ br: Response.json({ data: [] }) }), models);
    expect(models.find((m) => m.id === haiku)!.delisted).toBeUndefined();
    expect(err).toHaveBeenCalled();
  });

  it("treats an unavailable BlockRun entry as still listed", async () => {
    const models = copy();
    const br = Response.json({ data: [{ id: haiku, available: false, pricing: { input: 1, output: 2 } }] });
    await syncPaidModels(cfg, lists({ br }), models);
    expect(models.find((m) => m.id === haiku)!.delisted).toBe(false);
  });

  it("marks image models missing from the image list and keeps the mark on a failed read", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const models = copy();
    const get = () => models.find((m) => m.id === "openai/gpt-image-1")!;
    const imageFetch = (br: () => Response) =>
      vi.fn(async (url: string | URL | Request) => {
        const u = String(url);
        if (u === "https://br.test/api/v1/images/models") return br();
        if (u === "https://lt.test/v1/models") return Response.json({ data: [] });
        return new Response("nope", { status: 404 });
      }) as unknown as typeof fetch;
    await syncImageModels(cfg, imageFetch(() => Response.json({ data: [{ id: "other/img", pricing: { sizes: [] } }] })), models);
    expect(get().delisted).toBe(true);
    await syncImageModels(cfg, imageFetch(() => new Response("down", { status: 500 })), models);
    expect(get().delisted).toBe(true);
    const unparseable = () => Response.json({ data: [{ id: "openai/gpt-image-1", pricing: {} }] });
    await syncImageModels(cfg, imageFetch(unparseable), models);
    expect(get().delisted).toBe(false);
    await syncImageModels(cfg, imageFetch(() => Response.json({ data: [{ id: "other/img", pricing: { sizes: [] } }] })), models);
    expect(get().delisted).toBe(true);
    const listed = () => Response.json({ data: [{ id: "openai/gpt-image-1", pricing: { sizes: [{ width: 1024, height: 1024, price: 0.025 }] } }] });
    await syncImageModels(cfg, imageFetch(listed), models);
    expect(get().delisted).toBe(false);
    expect(MODELS.find((m) => m.id === "openai/gpt-image-1")!.delisted).toBeUndefined();
  });
});

describe("syncImageModels", () => {
  const fetchImpl = vi.fn(async (url: string | URL | Request) => {
    const u = String(url);
    if (u === "https://lt.test/v1/models") {
      return Response.json({ data: [{ id: "z-image-turbo", pricing: { request: "0.006" }, architecture: { output_modalities: ["image"] } }] });
    }
    if (u === "https://br.test/api/v1/images/models") {
      return Response.json({
        data: [
          {
            id: "openai/gpt-image-1",
            pricing: { sizes: [{ width: 1024, height: 1024, price: 0.025 }, { width: 1536, height: 1024, price: 0.05 }, { width: 2048, height: 2048, price: 0.09 }] },
          },
        ],
      });
    }
    return new Response("nope", { status: 404 });
  }) as unknown as typeof fetch;

  it("updates per-image prices of accepted sizes only, without touching the shared catalog", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const models = copy();
    const out = await syncImageModels(cfg, fetchImpl, models);
    expect(out.every((m) => m.kind === "image")).toBe(true);
    const gpt = models.find((m) => m.id === "openai/gpt-image-1")!;
    expect(gpt.image!.sizes).toEqual({ "1024x1024": 0.025, "1536x1024": 0.05, "1024x1536": 0.04 });
    expect(models.find((m) => m.upstreamId === "z-image-turbo")!.image!.sizes).toEqual({ "1024x1024": 0.006 });
    expect(MODELS.find((m) => m.id === "openai/gpt-image-1")!.image!.sizes["1024x1024"]).toBe(0.02);
  });

  it("leaves image models out of the per-token sync", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const out = await syncPaidModels(cfg, lists(), copy());
    expect(out.some((m) => m.kind === "image")).toBe(false);
  });
});

describe("syncSpeechModels", () => {
  it("updates per-character prices from both lists, without touching the shared catalog", async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      const u = String(url);
      if (u === "https://lt.test/v1/models") {
        return Response.json({ data: [{ id: "kokoro-82m", pricing: { input_character: "0.000001" }, architecture: { output_modalities: ["audio"] } }] });
      }
      if (u === "https://br.test/api/v1/models") {
        return Response.json({ data: [{ id: "elevenlabs/v3", pricing: { per_1k_chars: 0.09, transaction_fee: 0.002, max_input_chars: 5000 } }] });
      }
      return new Response("nope", { status: 404 });
    }) as unknown as typeof fetch;
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const models = SPEECH_MODELS.map((m) => ({ ...m }));
    const out = await syncSpeechModels(cfg, fetchImpl, models);
    expect(out).toHaveLength(SPEECH_MODELS.length);
    expect(models.find((m) => m.id === "elevenlabs/v3")!.speech).toMatchObject({ per1kChars: 0.09, requestFee: 0.002, maxChars: 5000 });
    expect(models.find((m) => m.upstreamId === "kokoro-82m")!.speech!.per1kChars).toBeCloseTo(0.001, 12);
    expect(SPEECH_MODELS.find((m) => m.id === "elevenlabs/v3")!.speech!.per1kChars).toBe(0.08);
  });
});

describe("syncAvailability", () => {
  const free = "nvidia/nemotron-3-super-120b";
  const list = (data: unknown[]) => vi.fn(async () => Response.json({ data })) as unknown as typeof fetch;

  it("copies BlockRun's available flag and keeps the last value for omitted models", async () => {
    const models = copy();
    await syncAvailability(cfg, list([{ id: "poolside/laguna-xs-2.1", available: false }, { id: free, available: true }]), models);
    expect(models.find((m) => m.id === "poolside/laguna-xs-2.1")!.available).toBe(false);
    expect(models.find((m) => m.id === free)!.available).toBe(true);
    await syncAvailability(cfg, list([]), models);
    expect(models.find((m) => m.id === "poolside/laguna-xs-2.1")!.available).toBe(false);
    await syncAvailability(cfg, list([{ id: "poolside/laguna-xs-2.1", available: true }]), models);
    expect(models.find((m) => m.id === "poolside/laguna-xs-2.1")!.available).toBe(true);
  });

  it("keeps the last value when the list fails", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const models = copy();
    models.find((m) => m.id === free)!.available = false;
    await syncAvailability(cfg, vi.fn(async () => new Response("down", { status: 503 })) as unknown as typeof fetch, models);
    expect(models.find((m) => m.id === free)!.available).toBe(false);
    expect(err).toHaveBeenCalled();
  });
});
