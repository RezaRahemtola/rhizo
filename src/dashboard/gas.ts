/**
 * Hedera network fees the agent account paid on mainnet, from the mirror node. Read-only: no ledger
 * rows, no HCS messages. Fees are summed in tinybars incrementally (by consensus timestamp) and
 * converted to USD at the mirror node's current exchange rate, so older fees are valued at today's rate.
 */
export type GasTrackerDeps = {
  /** Mainnet agent account, e.g. 0.0.10975873. */
  account: string;
  mirrorBase?: string;
  fetchImpl?: typeof fetch;
  ttlMs?: number;
  now?: () => number;
  /** Caps one refresh; the rest is picked up by the next one. */
  maxPages?: number;
};

export type GasTracker = {
  /** Last good USD value (undefined until the first refresh succeeds); starts a refresh when stale. */
  current: () => number | undefined;
  /** Last good total in HBAR as a decimal string with 8 decimals (undefined until the first refresh succeeds). */
  currentHbar: () => string | undefined;
  refresh: () => Promise<void>;
};

const formatHbar = (tinybars: bigint): string => `${tinybars / 100_000_000n}.${String(tinybars % 100_000_000n).padStart(8, "0")}`;

type MirrorTx = { transaction_id?: string; charged_tx_fee?: number; consensus_timestamp?: string };

export function createGasTracker(deps: GasTrackerDeps): GasTracker {
  const base = (deps.mirrorBase ?? "https://mainnet.mirrornode.hedera.com").replace(/\/+$/, "");
  const doFetch = deps.fetchImpl ?? fetch;
  const ttl = deps.ttlMs ?? 5 * 60_000;
  const now = deps.now ?? Date.now;
  const maxPages = deps.maxPages ?? 50;
  const payerPrefix = `${deps.account}-`;

  let tinybars = 0n;
  let lastTs: string | undefined;
  // The mirror can return empty pages that still link onwards; a capped refresh resumes from here.
  let resume: string | undefined;
  let usd: number | undefined;
  let hbar: string | undefined;
  let refreshedAt = -Infinity;
  let attemptedAt = -Infinity;
  let inFlight: Promise<void> | undefined;

  const getJson = async (url: string): Promise<any> => {
    const res = await doFetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`mirror node returned ${res.status} for ${url}`);
    return res.json();
  };

  const refreshOnce = async () => {
    const rate = (await getJson(`${base}/api/v1/network/exchangerate`))?.current_rate;
    const cents = Number(rate?.cent_equivalent);
    const hbars = Number(rate?.hbar_equivalent);
    if (!(cents > 0) || !(hbars > 0)) throw new Error("mirror node exchange rate is missing");
    const since = lastTs ? `&timestamp=gt:${lastTs}` : "";
    let url: string | undefined = resume ?? `${base}/api/v1/transactions?account.id=${deps.account}&limit=100&order=asc${since}`;
    for (let page = 0; url && page < maxPages; page++) {
      const body = await getJson(url);
      let pageBars = 0n;
      let pageTs = lastTs;
      for (const tx of (body?.transactions ?? []) as MirrorTx[]) {
        if (tx.consensus_timestamp) pageTs = tx.consensus_timestamp;
        if (tx.transaction_id?.startsWith(payerPrefix) && Number.isSafeInteger(tx.charged_tx_fee)) {
          pageBars += BigInt(tx.charged_tx_fee!);
        }
      }
      // A page counts only once fully read, so a failure mid-way never double counts.
      tinybars += pageBars;
      lastTs = pageTs;
      const next = body?.links?.next;
      url = typeof next === "string" && next ? (next.startsWith("http") ? next : `${base}${next}`) : undefined;
      resume = url;
    }
    usd = Math.round((Number(tinybars) / 1e8) * (cents / hbars / 100) * 1e6) / 1e6;
    hbar = formatHbar(tinybars);
    refreshedAt = now();
  };

  const refresh = () => {
    if (!inFlight) attemptedAt = now();
    inFlight ??= refreshOnce()
      .catch((err) => console.error(`[gas] mirror refresh failed: ${err instanceof Error ? err.message : "unknown error"}`))
      .finally(() => {
        inFlight = undefined;
      });
    return inFlight;
  };

  return {
    current: () => {
      // After a failure, retry at most once a minute.
      if (now() - refreshedAt >= ttl && now() - attemptedAt >= 60_000) void refresh();
      return usd;
    },
    currentHbar: () => {
      if (now() - refreshedAt >= ttl && now() - attemptedAt >= 60_000) void refresh();
      return hbar;
    },
    refresh,
  };
}
