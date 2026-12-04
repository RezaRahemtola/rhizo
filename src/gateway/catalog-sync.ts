import type { Config } from "../config.js";
import { MODELS, type ModelSpec } from "./models.js";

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

async function load(url: string, fetchImpl: typeof fetch): Promise<unknown> {
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`${url} returned ${res.status}`);
  return res.json();
}

/**
 * Refreshes the published per-token prices of the metered models, matched by upstream model id.
 * Upstreams that fail to answer keep their previous prices. Prices only feed `/v1/models` and the
 * LibertAI usage formula; quotes come from the upstream's own 402.
 */
export async function syncPaidModels(cfg: Cfg, fetchImpl: typeof fetch = fetch, models: ModelSpec[] = MODELS): Promise<ModelSpec[]> {
  const sources = {
    libertai: { url: `${cfg.libertaiApiBase}/v1/models`, parse: libertaiPrices },
    blockrun: { url: `${cfg.blockrunApiBase}/v1/models`, parse: blockrunPrices },
  } as const;
  const metered = models.filter((m) => m.billing === "metered");
  for (const upstream of ["libertai", "blockrun"] as const) {
    const mine = metered.filter((m) => m.upstream === upstream);
    if (mine.length === 0) continue;
    let prices: Map<string, Prices>;
    try {
      prices = sources[upstream].parse(await load(sources[upstream].url, fetchImpl));
    } catch (err) {
      console.error(`[catalog] ${upstream} price sync failed: ${err instanceof Error ? err.message : "unknown error"}`);
      continue;
    }
    for (const m of mine) {
      const p = prices.get(m.upstreamId);
      if (!p) {
        console.warn(`[catalog] ${upstream} no longer lists ${m.upstreamId}`);
        continue;
      }
      m.inPrice = p.inPrice;
      m.outPrice = p.outPrice;
      m.cachedPrice = p.cachedPrice;
    }
  }
  return metered;
}

export function startCatalogSync(cfg: Cfg, intervalMs = CATALOG_SYNC_MS): () => void {
  const run = () => void syncPaidModels(cfg).catch(() => {});
  run();
  const timer = setInterval(run, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
