import { log } from "../log.js";
/** x402 asset id of native HBAR on Hedera. */
export const HBAR_ASSET = "0.0.0";
export const HBAR_DECIMALS = 8;
/** Added to HBAR prices so a rate move between quote and conversion never costs us. */
export const HBAR_MARGIN_BPS = 200n;
export const HBAR_RATE_TTL_MS = 60_000;

const FAILURE_BACKOFF_MS = 10_000;
const MAINNET_MIRROR ="https://mainnet-public.mirrornode.hedera.com";

/** Hedera network exchange rate: hbarEquivalent HBAR are worth centEquivalent US cents. */
export type HbarRate = { cents: bigint; hbars: bigint };

/**
 * Tinybars for a USD amount in atomic USDC (1e-6 USD), plus the margin, rounded up.
 * 1 atomic USD = 1e-4 cents; 1 HBAR = 1e8 tinybars.
 */
export function usdToTinybars(usdAtomic: bigint, rate: HbarRate): bigint {
  const num = usdAtomic * 10_000n * rate.hbars * (10_000n + HBAR_MARGIN_BPS);
  const den = rate.cents * 10_000n;
  return (num + den - 1n) / den;
}

/**
 * Share of an HBAR payment owed back for a USD refund, at the payment's own HBAR/USD ratio
 * (paidTinybars for paidUsdAtomic, margin included), rounded down. A full USD refund returns every tinybar.
 */
export function refundTinybars(refundUsdAtomic: bigint, paidUsdAtomic: bigint, paidTinybars: bigint): bigint {
  if (paidUsdAtomic <= 0n || refundUsdAtomic <= 0n) return 0n;
  if (refundUsdAtomic >= paidUsdAtomic) return paidTinybars;
  return (refundUsdAtomic * paidTinybars) / paidUsdAtomic;
}

export function formatHbar(tinybars: bigint): string {
  const neg = tinybars < 0n;
  const abs = neg ? -tinybars : tinybars;
  return `${neg ? "-" : ""}${abs / 100_000_000n}.${(abs % 100_000_000n).toString().padStart(HBAR_DECIMALS, "0")}`;
}

export type HbarRateSource = {
  /** Fresh rate (refetched when older than the TTL), or undefined when the mirror node fails. */
  get(): Promise<HbarRate | undefined>;
  /** The last rate fetched within twice the TTL, without fetching. */
  peek(): HbarRate | undefined;
};

function parseRate(json: unknown): HbarRate | undefined {
  const r = (json as { current_rate?: { cent_equivalent?: unknown; hbar_equivalent?: unknown } } | null)?.current_rate;
  const cents = r?.cent_equivalent;
  const hbars = r?.hbar_equivalent;
  if (!Number.isSafeInteger(cents) || !Number.isSafeInteger(hbars) || (cents as number) <= 0 || (hbars as number) <= 0) return undefined;
  return { cents: BigInt(cents as number), hbars: BigInt(hbars as number) };
}

/** HBAR/USD from the mainnet mirror node exchange rate, the same for every network. A failed fetch drops the cached rate. */
export function createHbarRateSource(
  opts: { fetch?: typeof fetch; url?: string; ttlMs?: number; now?: () => number } = {},
): HbarRateSource {
  const doFetch = opts.fetch ?? fetch;
  const url = opts.url ?? `${MAINNET_MIRROR}/api/v1/network/exchangerate`;
  const ttl = opts.ttlMs ?? HBAR_RATE_TTL_MS;
  const now = opts.now ?? Date.now;
  let cached: { rate: HbarRate; at: number } | undefined;
  let inFlight: Promise<HbarRate | undefined> | undefined;
  // Every paid request awaits get(): after a failure, requests skip the fetch (and its timeout) for a while.
  let failedAt = -Infinity;

  const refresh = async (): Promise<HbarRate | undefined> => {
    try {
      const res = await doFetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(5_000) });
      if (!res.ok) throw new Error(`mirror node returned ${res.status}`);
      const rate = parseRate(await res.json());
      if (!rate) throw new Error("mirror node exchange rate is missing or invalid");
      cached = { rate, at: now() };
      return rate;
    } catch (err) {
      cached = undefined;
      failedAt = now();
      log.warn(`[hbar] exchange rate unavailable, offering USDC only: ${err instanceof Error ? err.message : "unknown error"}`);
      return undefined;
    }
  };

  return {
    get: async () => {
      if (cached && now() - cached.at < ttl) return cached.rate;
      if (now() - failedAt < FAILURE_BACKOFF_MS) return undefined;
      inFlight ??= refresh().finally(() => {
        inFlight = undefined;
      });
      return inFlight;
    },
    peek: () => (cached && now() - cached.at < 2 * ttl ? cached.rate : undefined),
  };
}
