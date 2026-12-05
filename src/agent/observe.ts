import type { Env } from "../config.js";
import { aavePrincipalUsd, aaveYieldUsd, baseOutflowPerDayUsd, lastDefiAt, lpBasisUsd } from "../db/defi.js";
import { aaveRoundTripGasUsd, baseTxUsd, type AavePosition } from "../base/aave.js";
import { ETH_SWAP_GAS } from "../base/eth-swap.js";
import type { Db } from "../db/index.js";
import { BRIDGE_PCT_FEE, bridgeEconomics, type BridgeQuote } from "../treasury/bridge.js";
import type { ChainlinkReader } from "../treasury/chainlink.js";
import { bestNode, type AccountInfo, type NodeInfo, type RewardPayout, type StakeNetwork } from "../treasury/mirror.js";
import { stakingFacts } from "../treasury/staking.js";
import { midHbarUsd, type PoolState } from "../treasury/saucerswap.js";
import { pairHbarUsd, SAUCER_V1, type LpPosition, type PairState } from "../treasury/saucerswap-v1.js";
import type { Compute } from "../compute/aleph.js";
import { defaultActionFees, type ActionFees } from "./fees.js";
import type { AgentState } from "./state.js";

/** A bridge sent this recently counts as in flight: its USDC is treated as already on Base. */
export const BRIDGE_IN_FLIGHT_MS = 6 * 3600_000;

export type ObserveDeps = {
  db: Db;
  env: Env;
  account: string;
  readAccount: () => Promise<AccountInfo>;
  readNodes: () => Promise<NodeInfo[]>;
  readStakeNetwork?: () => Promise<StakeNetwork>;
  readLastReward?: () => Promise<RewardPayout | null>;
  /** Fee in HBAR of the account's latest staking change; null when none. */
  readStakeChangeFee?: () => Promise<number | null>;
  /** Absent where the agent does not swap. */
  readPool?: () => Promise<PoolState>;
  chainlink: ChainlinkReader;
  readBase?: () => Promise<{ usdc: string | null; eth: string | null }>;
  /** Aave position, Base gas price and Chainlink ETH/USD on Base; absent where the agent has no Base DeFi. */
  readBaseDefi?: () => Promise<{ position: AavePosition; gasPriceWei: bigint; ethUsd: number }>;
  /** SaucerSwap V1 USDC-HBAR pair and the account's LP position; absent where the agent does not provide liquidity. */
  readLp?: () => Promise<{ pair: PairState; position: LpPosition }>;
  /** TEE only: Aleph credits of the VM owner. */
  readCompute?: () => Promise<Compute>;
  /** Native bridge fee in tinybars for this amount and receiver. */
  quoteBridgeFee?: (usdcAtomic: bigint, receiver: `0x${string}`) => Promise<bigint>;
  /** Hedera fees paid by the account over the last 24 h, in USD. */
  gasUsd24h?: () => number | null;
  /** Per-action fee estimate; defaultActionFees() applies when absent or failed. */
  estimateFees?: () => Promise<ActionFees>;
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

/** Ledger rows of `env` since `sinceIso`. */
export function ledgerWindow(db: Db, env: Env, sinceIso: string) {
  const one = (sql: string) => (db.prepare(sql).get(env, sinceIso) as { v: number | null }).v ?? 0;
  const where = `env = ? AND ts >= ?`;
  const revenue =
    one(`SELECT SUM(usd_value) AS v FROM ledger_entries WHERE ${where} AND kind IN ('revenue','sale','owner_revenue','owner_sale','yield')`) -
    one(`SELECT SUM(ABS(usd_value)) AS v FROM ledger_entries WHERE ${where} AND kind = 'refund'`);
  const upstream =
    one(`SELECT SUM(CAST(upstream_cost AS REAL)) AS v FROM ledger_entries WHERE ${where} AND kind IN ('sale','owner_sale')`) +
    one(`SELECT SUM(ABS(usd_value)) AS v FROM ledger_entries WHERE ${where} AND kind = 'upstream_cost'`);
  const inference = one(`SELECT SUM(ABS(usd_value)) AS v FROM ledger_entries WHERE ${where} AND kind = 'agent_inference_cost'`);
  const other =
    one(`SELECT SUM(ABS(usd_value)) AS v FROM ledger_entries WHERE ${where} AND kind IN ('hedera_fee','bridge','trading_fee','compute_cost')`) -
    one(`SELECT SUM(usd_value) AS v FROM ledger_entries WHERE ${where} AND kind = 'swap'`);
  return { revenue: round6(revenue), upstream: round6(upstream), inference: round6(inference), other: round6(other) };
}

/** USDC sent by bridges of `env` since `sinceIso`, net of the bridge's percentage fee. */
export function bridgedSince(db: Db, env: Env, sinceIso: string): number {
  const r = db
    .prepare(`SELECT SUM(ABS(CAST(amount AS REAL))) AS v FROM ledger_entries WHERE env = ? AND kind = 'bridge' AND ts >= ?`)
    .get(env, sinceIso) as { v: number | null };
  return round6((r.v ?? 0) * (1 - BRIDGE_PCT_FEE));
}

export function decisionCounters(db: Db, env: Env, nowMs: number): AgentState["counters"] {
  const dayStart = new Date(nowMs);
  dayStart.setUTCHours(0, 0, 0, 0);
  const swaps = db
    .prepare(
      `SELECT COUNT(*) AS n FROM decisions WHERE env = ? AND action IN ('swap_hbar_to_usdc','swap_usdc_to_hbar')
         AND outcome LIKE 'executed%' AND ts >= ?`,
    )
    .get(env, dayStart.toISOString()) as { n: number };
  const bridges = db
    .prepare(`SELECT COUNT(*) AS n FROM decisions WHERE env = ? AND action = 'bridge_to_base' AND outcome LIKE 'executed%' AND ts >= ?`)
    .get(env, dayStart.toISOString()) as { n: number };
  const creditBuys = db
    // A failed buy may have settled its payment, so it counts against the daily cap too.
    .prepare(
      `SELECT COUNT(*) AS n FROM decisions WHERE env = ? AND action = 'buy_compute_credits'
         AND (outcome LIKE 'executed%' OR outcome LIKE 'failed%') AND ts >= ?`,
    )
    .get(env, dayStart.toISOString()) as { n: number };
  const stake = db
    .prepare(`SELECT MAX(ts) AS ts FROM decisions WHERE env = ? AND action = 'stake_hbar' AND outcome LIKE 'executed%'`)
    .get(env) as { ts: string | null };
  return {
    swapsToday: swaps.n,
    bridgesToday: bridges.n,
    creditBuysToday: creditBuys.n,
    lastStakeAt: stake.ts,
    lastAaveSupplyAt: lastDefiAt(db, env, "aave_supply"),
    lastAaveWithdrawAt: lastDefiAt(db, env, "aave_withdraw"),
    lastEthSwapAt: lastDefiAt(db, env, "swap_usdc_to_eth"),
  };
}

export async function observe(deps: ObserveDeps): Promise<AgentState> {
  const now = (deps.now ?? Date.now)();
  const errors: string[] = [];
  const [acct, nodes, pool, cl, base, network, lastReward, changeFee, estFees, compute, defi, lpRead] = await Promise.all([
    settle("hedera account", deps.readAccount(), errors),
    settle("node list", deps.readNodes(), errors),
    settle("saucerswap pool", deps.readPool?.(), errors),
    settle("chainlink HBAR/USD", deps.chainlink("HBAR/USD"), errors),
    settle("base balance", deps.readBase?.(), errors),
    settle("stake network", deps.readStakeNetwork?.(), errors),
    settle("staking rewards", deps.readLastReward?.(), errors),
    settle("staking change fee", deps.readStakeChangeFee?.(), errors),
    settle("fee estimate", deps.estimateFees?.(), errors),
    settle("aleph compute", deps.readCompute?.(), errors),
    settle("base defi", deps.readBaseDefi?.(), errors),
    settle("saucerswap v1 lp", deps.readLp?.(), errors),
  ]);
  const fees = estFees ?? defaultActionFees();

  const chainlinkHbarUsd = cl?.price ?? null;
  const saucerHbarUsd = pool ? midHbarUsd(pool.sqrtPriceX96) : null;
  const deviation = chainlinkHbarUsd !== null && saucerHbarUsd !== null ? Math.abs(saucerHbarUsd - chainlinkHbarUsd) / chainlinkHbarUsd : null;

  const day = ledgerWindow(deps.db, deps.env, new Date(now - DAY_MS).toISOString());
  const three = ledgerWindow(deps.db, deps.env, new Date(now - 3 * DAY_MS).toISOString());
  const gasUsd = deps.gasUsd24h?.() ?? null;
  const avgDailyBaseSpendUsd = round6((three.upstream + three.inference) / 3);
  const baseUsdc = base?.usdc != null ? Number(base.usdc) : null;
  const bridgeInFlightUsdc = bridgedSince(deps.db, deps.env, new Date(now - BRIDGE_IN_FLIGHT_MS).toISOString());
  const baseRunwayDays = baseUsdc !== null && avgDailyBaseSpendUsd > 0 ? Math.round(((baseUsdc + bridgeInFlightUsdc) / avgDailyBaseSpendUsd) * 10) / 10 : null;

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
  // The cached quote holds the native fee only; the share shown and guarded also counts the Hedera gas and approve.
  if (bridge && chainlinkHbarUsd !== null) {
    bridge = { ...bridge, feeShare: bridgeEconomics(bridge.amountUsdc, bridge.feeUsd + fees.bridge_to_base.hbar * chainlinkHbarUsd).feeShare };
  }

  const ethUsd = defi?.ethUsd ?? null;
  const baseGas = defi
    ? {
        gasPriceGwei: Number(defi.gasPriceWei) / 1e9,
        aaveRoundTripUsd: round6(aaveRoundTripGasUsd(defi.gasPriceWei, defi.ethUsd)),
        ethSwapUsd: round6(baseTxUsd(ETH_SWAP_GAS.approve, defi.gasPriceWei, defi.ethUsd) + baseTxUsd(ETH_SWAP_GAS.swap, defi.gasPriceWei, defi.ethUsd)),
      }
    : null;
  let aave: AgentState["aave"] = null;
  if (defi) {
    const valueUsd = Number(defi.position.aTokenAtomic) / 1e6;
    const booked = round6(aavePrincipalUsd(deps.db, deps.env));
    // No booked principal with an aToken balance: the books lost the supplies (ephemeral DB), so the whole balance
    // counts as principal and only realized interest as earned.
    const principalUsd = booked <= 1e-6 && valueUsd > 0 ? valueUsd : booked;
    // Realized interest plus what the aToken holds above the principal.
    const earnedUsd = round6(aaveYieldUsd(deps.db, deps.env) + valueUsd - principalUsd);
    aave = { principalUsd, valueUsd, earnedUsd, apr: defi.position.apr, flags: defi.position.flags };
  }
  let lp: AgentState["lp"] = null;
  if (lpRead) {
    const usdc = Number(lpRead.position.usdcAtomic) / 1e6;
    const hbar = Number(lpRead.position.tinybar) / 1e8;
    const pairPx = pairHbarUsd(lpRead.pair);
    lp = {
      lpAtomic: lpRead.position.lpAtomic.toString(),
      usdc,
      hbar,
      // HBAR valued at Chainlink when fresh, else at the pair price.
      valueUsd: round6(usdc + hbar * (chainlinkHbarUsd ?? pairPx)),
      basisUsd: round6(lpBasisUsd(deps.db, deps.env, SAUCER_V1[deps.env].pair)),
      pairHbarUsd: pairPx,
      associated: lpRead.position.associated,
    };
  }

  return {
    at: new Date(now).toISOString(),
    env: deps.env,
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
    bridgeInFlightUsdc,
    baseRunwayDays,
    prices: { chainlinkHbarUsd, chainlinkUpdatedAt: cl ? new Date(cl.updatedAt * 1000).toISOString() : null, saucerHbarUsd, deviation },
    staking: acct
      ? { stakedNodeId: acct.stakedNodeId, pendingRewardHbar: acct.pendingRewardHbar, declineReward: acct.declineReward, stakePeriodStart: acct.stakePeriodStart }
      : null,
    stakingFacts: acct ? stakingFacts({ account: acct, nodes, network, lastReward, changeFeeHbar: changeFee, hbarUsd: chainlinkHbarUsd, now }) : null,
    nodes: nodes ?? [],
    bestNodeId: nodes ? (bestNode(nodes)?.nodeId ?? null) : null,
    bridge,
    fees,
    compute: compute ?? null,
    baseSpendPerDayUsd: round6(baseOutflowPerDayUsd(deps.db, deps.env, now)),
    ethUsd,
    baseGas,
    aave,
    lp,
    counters: decisionCounters(deps.db, deps.env, now),
    errors,
  };
}
