import type { Config } from "../config.js";
import { MODELS, kindOf, type ModelSpec } from "./models.js";
import { log } from "../log.js";

type Prices = Pick<ModelSpec, "inPrice" | "outPrice" | "cachedPrice">;
type Cfg = Pick<Config, "blockrunApiBase" | "libertaiApiBase">;

export const CATALOG_SYNC_MS = 5 * 60_000;

function num(v: unknown): number | undefined {
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : undefined;
}

// LibertAI publishes USD per token as strings.
function libertaiPrices(json: any): Map<string, Prices> {
  const out = new Map<string, Prices>();
  for (const m of json?.data ?? []) {
    const inPrice = num(m?.pricing?.prompt);
    const outPrice = num(m?.pricing?.completion);
    if (typeof m?.id !== "string" || inPrice === undefined || outPrice === undefined) continue;
    out.set(m.id, { inPrice, outPrice, cachedPrice: num(m.pricing.input_cache_read) });
  }
  return out;
}

// BlockRun publishes USD per 1M tokens as numbers.
function blockrunPrices(json: any): Map<string, Prices> {
  const out = new Map<string, Prices>();
  for (const m of json?.data ?? []) {
    const p = m?.pricing;
    const inM = num(p?.input);
    const outM = num(p?.output);
    if (typeof m?.id !== "string" || inM === undefined || outM === undefined || m.available === false) continue;
    const cachedM = num(p.cache_read);
    out.set(m.id, { inPrice: inM / 1e6, outPrice: outM / 1e6, cachedPrice: cachedM === undefined ? undefined : cachedM / 1e6 });
  }
  return out;
}

type SizePrices = Map<string, Record<string, number>>;

// BlockRun's image list has USD per image by size; the per-request fee is not in it.
function blockrunImagePrices(json: any): SizePrices {
  const out: SizePrices = new Map();
  for (const m of json?.data ?? []) {
    if (typeof m?.id !== "string" || !Array.isArray(m?.pricing?.sizes)) continue;
    const sizes: Record<string, number> = {};
    for (const s of m.pricing.sizes) {
      const price = num(s?.price);
      if (Number.isInteger(s?.width) && Number.isInteger(s?.height) && price !== undefined) sizes[`${s.width}x${s.height}`] = price;
    }
    out.set(m.id, sizes);
  }
  return out;
}

// LibertAI prices an image model per request, which is per image.
function libertaiImagePrices(json: any): SizePrices {
  const out: SizePrices = new Map();
  for (const m of json?.data ?? []) {
    const price = num(m?.pricing?.request);
    if (typeof m?.id === "string" && price !== undefined && m?.architecture?.output_modalities?.includes("image")) out.set(m.id, { "*": price });
  }
  return out;
}

async function load(url: string, fetchImpl: typeof fetch): Promise<unknown> {
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`${url} returned ${res.status}`);
  const json: any = await res.json();
  if (!Array.isArray(json?.data) || json.data.length === 0) throw new Error(`${url} returned no models`);
  return json;
}

/** Marks the model delisted or listed again; only called after a successful read of the upstream's list. */
function setListed(upstream: string, m: ModelSpec, listed: boolean): void {
  if (!listed && !m.delisted) log.warn(`[catalog] ${upstream} no longer lists ${m.upstreamId}`);
  m.delisted = !listed;
}

function listedIds(json: any): Set<string> {
  return new Set((json?.data ?? []).map((m: any) => m?.id).filter((id: unknown): id is string => typeof id === "string"));
}

/**
 * Refreshes the published per-token prices of the metered models, matched by upstream model id, and marks models the
 * upstream's list omits as delisted (an `available: false` entry is still listed).
 * Upstreams that fail to answer keep their previous prices and delisted state. Prices only feed `/v1/models` and the
 * LibertAI usage formula; quotes come from the upstream's own 402.
 */
export async function syncPaidModels(cfg: Cfg, fetchImpl: typeof fetch = fetch, models: ModelSpec[] = MODELS): Promise<ModelSpec[]> {
  const sources = {
    libertai: { url: `${cfg.libertaiApiBase}/v1/models`, parse: libertaiPrices },
    blockrun: { url: `${cfg.blockrunApiBase}/v1/models`, parse: blockrunPrices },
  } as const;
  const metered = models.filter((m) => m.billing === "metered" && kindOf(m) === "chat");
  for (const upstream of ["libertai", "blockrun"] as const) {
    const mine = metered.filter((m) => m.upstream === upstream);
    if (mine.length === 0) continue;
    let prices: Map<string, Prices>;
    let ids: Set<string>;
    try {
      const json = await load(sources[upstream].url, fetchImpl);
      prices = sources[upstream].parse(json);
      ids = listedIds(json);
    } catch (err) {
      log.error(`[catalog] ${upstream} price sync failed: ${err instanceof Error ? err.message : "unknown error"}`);
      continue;
    }
    for (const m of mine) {
      const p = prices.get(m.upstreamId);
      setListed(upstream, m, ids.has(m.upstreamId));
      if (!p) continue;
      m.inPrice = p.inPrice;
      m.outPrice = p.outPrice;
      m.cachedPrice = p.cachedPrice;
    }
  }
  return metered;
}

/**
 * Refreshes the per-image prices of the image models. Only the sizes already accepted are updated
 * (a new upstream size stays refused until it is verified); the object is replaced, never mutated.
 */
export async function syncImageModels(cfg: Cfg, fetchImpl: typeof fetch = fetch, models: ModelSpec[] = MODELS): Promise<ModelSpec[]> {
  const sources = {
    libertai: { url: `${cfg.libertaiApiBase}/v1/models`, parse: libertaiImagePrices },
    blockrun: { url: `${cfg.blockrunApiBase}/v1/images/models`, parse: blockrunImagePrices },
  } as const;
  const images = models.filter((m) => kindOf(m) === "image" && m.image);
  for (const upstream of ["libertai", "blockrun"] as const) {
    const mine = images.filter((m) => m.upstream === upstream);
    if (mine.length === 0) continue;
    let prices: SizePrices;
    let ids: Set<string>;
    try {
      const json = await load(sources[upstream].url, fetchImpl);
      prices = sources[upstream].parse(json);
      ids = listedIds(json);
    } catch (err) {
      log.error(`[catalog] ${upstream} image price sync failed: ${err instanceof Error ? err.message : "unknown error"}`);
      continue;
    }
    for (const m of mine) {
      const p = prices.get(m.upstreamId);
      setListed(upstream, m, ids.has(m.upstreamId));
      if (!p) continue;
      const sizes = Object.fromEntries(Object.entries(m.image!.sizes).map(([size, old]) => [size, p[size] ?? p["*"] ?? old]));
      m.image = { ...m.image!, sizes };
    }
  }
  return images;
}

type CharPrices = Map<string, { per1kChars: number; requestFee?: number }>;

// BlockRun's main list has speech models with USD per 1k characters and the per-request fee.
function blockrunSpeechPrices(json: any): CharPrices {
  const out: CharPrices = new Map();
  for (const m of json?.data ?? []) {
    const per1kChars = num(m?.pricing?.per_1k_chars);
    if (typeof m?.id === "string" && per1kChars !== undefined) out.set(m.id, { per1kChars, requestFee: num(m.pricing.transaction_fee) });
  }
  return out;
}

// LibertAI prices speech per input character.
function libertaiSpeechPrices(json: any): CharPrices {
  const out: CharPrices = new Map();
  for (const m of json?.data ?? []) {
    const perChar = num(m?.pricing?.input_character);
    if (typeof m?.id === "string" && perChar !== undefined && m?.architecture?.output_modalities?.includes("audio")) {
      out.set(m.id, { per1kChars: perChar * 1000 });
    }
  }
  return out;
}

/** Refreshes the per-character prices of the speech models; the object is replaced, never mutated. */
export async function syncSpeechModels(cfg: Cfg, fetchImpl: typeof fetch = fetch, models: ModelSpec[] = MODELS): Promise<ModelSpec[]> {
  const sources = {
    libertai: { url: `${cfg.libertaiApiBase}/v1/models`, parse: libertaiSpeechPrices },
    blockrun: { url: `${cfg.blockrunApiBase}/v1/models`, parse: blockrunSpeechPrices },
  } as const;
  const speech = models.filter((m) => kindOf(m) === "speech" && m.speech);
  for (const upstream of ["libertai", "blockrun"] as const) {
    const mine = speech.filter((m) => m.upstream === upstream);
    if (mine.length === 0) continue;
    let prices: CharPrices;
    let ids: Set<string>;
    try {
      const json = await load(sources[upstream].url, fetchImpl);
      prices = sources[upstream].parse(json);
      ids = listedIds(json);
    } catch (err) {
      log.error(`[catalog] ${upstream} speech price sync failed: ${err instanceof Error ? err.message : "unknown error"}`);
      continue;
    }
    for (const m of mine) {
      const p = prices.get(m.upstreamId);
      setListed(upstream, m, ids.has(m.upstreamId));
      if (!p) continue;
      m.speech = { ...m.speech!, per1kChars: p.per1kChars, ...(p.requestFee !== undefined ? { requestFee: p.requestFee } : {}) };
    }
  }
  return speech;
}

/** BlockRun limits its list to 100 requests per hour per IP. */
export const AVAILABILITY_SYNC_MS = 10 * 60_000;

/**
 * Copies BlockRun's `available` flag onto the listed BlockRun chat models. A failed read, or a model the list omits,
 * keeps the last known value.
 */
export async function syncAvailability(cfg: Cfg, fetchImpl: typeof fetch = fetch, models: ModelSpec[] = MODELS): Promise<ModelSpec[]> {
  const mine = models.filter((m) => m.upstream === "blockrun" && kindOf(m) === "chat");
  let json: any;
  try {
    json = await load(`${cfg.blockrunApiBase}/v1/models`, fetchImpl);
  } catch (err) {
    log.error(`[catalog] blockrun availability sync failed: ${err instanceof Error ? err.message : "unknown error"}`);
    return mine;
  }
  const flags = new Map<string, boolean>();
  for (const m of json?.data ?? []) if (typeof m?.id === "string" && typeof m.available === "boolean") flags.set(m.id, m.available);
  for (const m of mine) {
    const flag = flags.get(m.upstreamId);
    if (flag !== undefined) m.available = flag;
  }
  return mine;
}

export function startCatalogSync(cfg: Cfg, intervalMs = CATALOG_SYNC_MS): () => void {
  const availability = () => void syncAvailability(cfg).catch(() => {});
  availability();
  const availabilityTimer = setInterval(availability, AVAILABILITY_SYNC_MS);
  availabilityTimer.unref();
  const run = () => {
    void syncPaidModels(cfg).catch(() => {});
    void syncImageModels(cfg).catch(() => {});
    void syncSpeechModels(cfg).catch(() => {});
  };
  run();
  const timer = setInterval(run, intervalMs);
  timer.unref();
  return () => {
    clearInterval(timer);
    clearInterval(availabilityTimer);
  };
}
