import { erc20Abi, formatEther, formatUnits, type PublicClient } from "viem";
import { log } from "../log.js";

export const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as const;

export type BaseBalance = {
  address: string;
  /** Decimal USDC, 6 decimals; null until the first successful read. */
  usdc: string | null;
  /** Decimal ETH, 18 decimals; null until the first successful read. */
  eth: string | null;
  explorerUrl: string;
};

export type BaseBalanceReader = {
  get: () => Promise<BaseBalance>;
  /** True when no read succeeded within twice the TTL: get() then serves a value that may hide recent spends. */
  stale?: () => boolean;
  /** Makes the next get() read the chain, e.g. after a tx moved funds. */
  invalidate?: () => void;
};

type Deps = {
  address: `0x${string}`;
  publicClient: Pick<PublicClient, "readContract" | "getBalance">;
  ttlMs?: number;
  now?: () => number;
};

/** Reads are cached for the TTL; a failed read keeps the last good value (null fields before any success). */
export function createBaseBalanceReader(deps: Deps): BaseBalanceReader {
  const ttl = deps.ttlMs ?? 60_000;
  const now = deps.now ?? Date.now;
  let last: BaseBalance = { address: deps.address, usdc: null, eth: null, explorerUrl: `https://basescan.org/address/${deps.address}` };
  let at = -Infinity;
  let goodAt = -Infinity;
  let inFlight: Promise<void> | undefined;
  /** Bumped by invalidate(): a read started before it does not refresh `at`, so the next get() reads again. */
  let gen = 0;

  const read = async () => {
    const g = gen;
    try {
      const [usdc, eth] = await Promise.all([
        deps.publicClient.readContract({ address: BASE_USDC, abi: erc20Abi, functionName: "balanceOf", args: [deps.address] }),
        deps.publicClient.getBalance({ address: deps.address }),
      ]);
      last = { ...last, usdc: formatUnits(usdc as bigint, 6), eth: formatEther(eth) };
      goodAt = now();
    } catch (err) {
      log.error(`[base] balance read failed: ${err instanceof Error ? err.message.split("\n")[0] : "unknown error"}`);
    }
    if (g === gen) at = now();
  };

  return {
    get: async () => {
      // Two rounds at most: the second covers a read that was in flight when invalidate() ran.
      for (let round = 0; round < 2 && now() - at >= ttl; round++) {
        inFlight ??= read().finally(() => {
          inFlight = undefined;
        });
        await inFlight;
      }
      return last;
    },
    stale: () => now() - goodAt > 2 * ttl,
    invalidate: () => {
      gen++;
      at = -Infinity;
    },
  };
}
