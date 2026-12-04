import type { Env } from "../config.js";

const MIRROR_URL: Record<Env, string> = {
  testnet: "https://testnet.mirrornode.hedera.com",
  mainnet: "https://mainnet.mirrornode.hedera.com",
};
const CACHE_TTL_MS = 60_000;
const LOOKUP_TIMEOUT_MS = 3_000;
const CACHE_MAX_ENTRIES = 1_000;
const ACCOUNT_ID = /^\d{1,10}\.\d{1,10}\.\d{1,12}$/;

export function hollowAccountMessage(account: string): string {
  return `Your Hedera account ${account} has no key on-chain yet (it was created by sending to its EVM address). Sign any transaction with it once, for example send 1 tinybar from it, then retry.`;
}

// A hollow account has a null key on the mirror node. Any lookup failure counts as not hollow so
// the original verify error is kept.
export function createHollowChecker(now: () => number = Date.now) {
  const cache = new Map<string, { hollow: boolean; at: number }>();
  return async function isHollow(env: Env, account: string): Promise<boolean> {
    const cacheKey = `${env}:${account}`;
    const hit = cache.get(cacheKey);
    if (hit && now() - hit.at < CACHE_TTL_MS) return hit.hollow;
    if (hit) cache.delete(cacheKey);
    try {
      if (!ACCOUNT_ID.test(account)) return false;
      const res = await fetch(`${MIRROR_URL[env]}/api/v1/accounts/${account}`, {
        signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
      });
      if (!res.ok) return false;
      const data = (await res.json()) as { key?: unknown };
      const hollow = data.key === null;
      // Map keeps insertion order, so the first key is the oldest entry.
      if (cache.size >= CACHE_MAX_ENTRIES) cache.delete(cache.keys().next().value!);
      cache.set(cacheKey, { hollow, at: now() });
      return hollow;
    } catch {
      return false;
    }
  };
}
