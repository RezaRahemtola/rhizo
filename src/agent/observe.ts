import type { Db } from "../db/index.js";
import { bridgeEconomics, type BridgeQuote } from "../treasury/bridge.js";
import type { ChainlinkReader } from "../treasury/chainlink.js";
import { bestNode, type AccountInfo, type NodeInfo, type RewardPayout, type StakeNetwork } from "../treasury/mirror.js";
import { stakingFacts } from "../treasury/staking.js";
import { midHbarUsd, type PoolState } from "../treasury/saucerswap.js";
import type { AgentState } from "./state.js";

export const DEFAULT_SWAP_GAS_HBAR = 0.35;

export type ObserveDeps = {
  db: Db;
  account: string;
  readAccount: () => Promise<AccountInfo>;
  readNodes: () => Promise<NodeInfo[]>;
  readStakeNetwork?: () => Promise<StakeNetwork>;
  readLastReward?: () => Promise<RewardPayout | null>;
  /** Fee in HBAR of the account's latest staking change; null when none. */
  readStakeChangeFee?: () => Promise<number | null>;
  readPool: () => Promise<PoolState>;
  chainlink: ChainlinkReader;
  readBase?: () => Promise<{ usdc: string | null; eth: string | null }>;
  /** Native bridge fee in tinybars for this amount and receiver. */
  quoteBridgeFee?: (usdcAtomic: bigint, receiver: `0x${string}`) => Promise<bigint>;
  /** Hedera fees paid by the account over the last 24 h, in USD. */
  gasUsd24h?: () => number | null;
  /** Expected HBAR fee of one swap; DEFAULT_SWAP_GAS_HBAR applies when absent or null. */
  swapGasHbar?: () => number | null;
  /** Holds the bridge quote between cycles; it is refreshed at most once a day. */
  bridgeCache?: { value?: BridgeQuote };
  now?: () => number;
};

const DAY_MS = 24 * 3600_000;
const BRIDGE_REFERENCE_USDC = 10;
const round6 = (n: number) => Math.round(n * 1e6) / 1e6;
const msg = (e: unknown) => (e instanceof Error ? e.message.split("\n")[0]! : String(e)).slice(0, 160);

async function settle<T>(label: string, p: Promise<T> | undefined, errors: string[]): Promise<T | undefined> {
  if (!p) return undefined;
  try {
    return await p;
  } catch (e) {
    errors.push(`${label}: ${msg(e)}`);
    return undefined;
  }
}

/** Mainnet ledger and decision rows since `sinceIso`. */
export function ledgerWindow(db: Db, sinceIso: string) {
  const one = (sql: string) => (db.prepare(sql).get(sinceIso) as { v: number | null }).v ?? 0;
  const where = `env = 'mainnet' AND ts >= ?`;
  const revenue =
    one(`SELECT SUM(usd_value) AS v FROM ledger_entries WHERE ${where} AND kind IN ('revenue','sale','owner_revenue','owner_sale')`) -
    one(`SELECT SUM(ABS(usd_value)) AS v FROM ledger_entries WHERE ${where} AND kind = 'refund'`);
  const upstream =
    one(`SELECT SUM(CAST(upstream_cost AS REAL)) AS v FROM ledger_entries WHERE ${where} AND kind IN ('sale','owner_sale')`) +
    one(`SELECT SUM(ABS(usd_value)) AS v FROM ledger_entries WHERE ${where} AND kind = 'upstream_cost'`);
  const inference = one(`SELECT SUM(ABS(usd_value)) AS v FROM ledger_entries WHERE ${where} AND kind = 'agent_inference_cost'`);
  const other =
    one(`SELECT SUM(ABS(usd_value)) AS v FROM ledger_entries WHERE ${where} AND kind IN ('hedera_fee','bridge','trading_fee')`) -
    one(`SELECT SUM(usd_value) AS v FROM ledger_entries WHERE ${where} AND kind = 'swap'`);
  return { revenue: round6(revenue), upstream: round6(upstream), inference: round6(inference), other: round6(other) };
}

export function decisionCounters(db: Db, nowMs: number): AgentState["counters"] {
  const dayStart = new Date(nowMs);
  dayStart.setUTCHours(0, 0, 0, 0);
  const swaps = db
    .prepare(
      `SELECT COUNT(*) AS n FROM decisions WHERE env = 'mainnet' AND action IN ('swap_hbar_to_usdc','swap_usdc_to_hbar')
         AND outcome LIKE 'executed%' AND ts >= ?`,
    )
    .get(dayStart.toISOString()) as { n: number };
  const stake = db
    .prepare(`SELECT MAX(ts) AS ts FROM decisions WHERE env = 'mainnet' AND action = 'stake_hbar' AND outcome LIKE 'executed%'`)
    .get() as { ts: string | null };
  return { swapsToday: swaps.n, lastStakeAt: stake.ts };
}

export async function observe(deps: ObserveDeps): Promise<AgentState> {
  const now = (deps.now ?? Date.now)();
  const errors: string[] = [];
  const [acct, nodes, pool, cl, base, network, lastReward, changeFee] = await Promise.all([
    settle("hedera account", deps.readAccount(), errors),
    settle("node list", deps.readNodes(), errors),
    settle("saucerswap pool", deps.readPool(), errors),
    settle("chainlink HBAR/USD", deps.chainlink("HBAR/USD"), errors),
    settle("base balance", deps.readBase?.(), errors),
    settle("stake network", deps.readStakeNetwork?.(), errors),
    settle("staking rewards", deps.readLastReward?.(), errors),
    settle("staking change fee", deps.readStakeChangeFee?.(), errors),
  ]);

  const chainlinkHbarUsd = cl?.price ?? null;
  const saucerHbarUsd = pool ? midHbarUsd(pool.sqrtPriceX96) : null;
  const deviation = chainlinkHbarUsd !== null && saucerHbarUsd !== null ? Math.abs(saucerHbarUsd - chainlinkHbarUsd) / chainlinkHbarUsd : null;

  const day = ledgerWindow(deps.db, new Date(now - DAY_MS).toISOString());
  const three = ledgerWindow(deps.db, new Date(now - 3 * DAY_MS).toISOString());
  const gasUsd = deps.gasUsd24h?.() ?? null;
  const avgDailyBaseSpendUsd = round6((three.upstream + three.inference) / 3);
  const baseUsdc = base?.usdc != null ? Number(base.usdc) : null;
  const baseRunwayDays = baseUsdc !== null && avgDailyBaseSpendUsd > 0 ? Math.round((baseUsdc / avgDailyBaseSpendUsd) * 10) / 10 : null;

  const cache = deps.bridgeCache ?? {};
  let bridge = cache.value ?? null;
  if (deps.quoteBridgeFee && acct && chainlinkHbarUsd !== null && (!bridge || now - Date.parse(bridge.at) >= DAY_MS)) {
    const usdc = Number(acct.usdcAtomic) / 1e6;
    const amountUsdc = usdc >= 1 ? Math.floor(usdc * 100) / 100 : BRIDGE_REFERENCE_USDC;
    const fee = await settle("bridge quote", deps.quoteBridgeFee(BigInt(Math.round(amountUsdc * 1e6)), acct.evmAddress), errors);
    if (fee !== undefined) {
      const feeHbar = Number(fee) / 1e8;
      const feeUsd = round6(feeHbar * chainlinkHbarUsd);
      bridge = { amountUsdc, feeHbar, feeUsd, feeShare: bridgeEconomics(amountUsdc, feeUsd).feeShare, at: new Date(now).toISOString() };
      cache.value = bridge;
    }
  }

  return {
    at: new Date(now).toISOString(),
    account: deps.account,
    hedera: acct ? { hbar: acct.hbar, usdc: Number(acct.usdcAtomic) / 1e6 } : null,
    base: base ? { usdc: baseUsdc, eth: base.eth != null ? Number(base.eth) : null } : null,
    pnl24h: {
      revenueUsd: day.revenue,
      upstreamUsd: day.upstream,
      inferenceUsd: day.inference,
      otherCostsUsd: day.other,
      gasUsd,
      netUsd: round6(day.revenue - day.upstream - day.inference - day.other - (gasUsd ?? 0)),
    },
    avgDailyBaseSpendUsd,
    baseRunwayDays,
    prices: { chainlinkHbarUsd, chainlinkUpdatedAt: cl ? new Date(cl.updatedAt * 1000).toISOString() : null, saucerHbarUsd, deviation },
    staking: acct
      ? { stakedNodeId: acct.stakedNodeId, pendingRewardHbar: acct.pendingRewardHbar, declineReward: acct.declineReward, stakePeriodStart: acct.stakePeriodStart }
      : null,
    stakingFacts: acct ? stakingFacts({ account: acct, nodes, network, lastReward, changeFeeHbar: changeFee, hbarUsd: chainlinkHbarUsd, now }) : null,
    nodes: nodes ?? [],
    bestNodeId: nodes ? (bestNode(nodes)?.nodeId ?? null) : null,
    bridge,
    swapGasHbar: deps.swapGasHbar?.() ?? DEFAULT_SWAP_GAS_HBAR,
    counters: decisionCounters(deps.db, now),
    errors,
  };
}
