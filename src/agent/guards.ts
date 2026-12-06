import { BRIDGE_PCT_FEE, bridgeEconomics } from "../treasury/bridge.js";
import type { Action } from "./actions.js";
import { CREDIT_MIN_USD } from "../compute/aleph.js";
import { AAVE_GAS, baseTxUsd, minProfitableDepositUsd } from "../base/aave.js";
import { ETH_SWAP_GAS } from "../base/eth-swap.js";
import type { AgentState } from "./state.js";

export type Limits = {
  maxSwapUsd: number;
  /** HBAR kept for gas, HCS messages and refunds. */
  minHbarReserve: number;
  /** Largest |SaucerSwap - Chainlink| / Chainlink allowed for a swap. */
  maxPriceDeviation: number;
  maxSwapsPerDay: number;
  /** amountOutMinimum = quote * (1 - slippage). */
  slippage: number;
  stakeIntervalMs: number;
  bridgeMaxFeeShare: number;
  baseRunwayDaysForBridge: number;
  /** Largest estimated swap fee / swap value; waived for USDC -> HBAR while HBAR is below the reserve. */
  maxSwapGasShare: number;
  maxBridgesPerDay: number;
  maxCreditBuyUsd: number;
  maxCreditBuysPerDay: number;
  /** Credits are bought only while compute runway is below this. */
  creditRunwayDaysToBuy: number;
  minBaseUsdcAfterBuy: number;
  aaveMaxDepositUsd: number;
  /** Base USDC above this many days of spend is supplied to Aave. */
  aaveDepositRunwayDays: number;
  /** Below this many days of spend Aave is withdrawn from, back to aaveDepositRunwayDays. */
  aaveWithdrawRunwayDays: number;
  /** One agent supply and one agent withdraw per interval. */
  aaveIntervalMs: number;
  /** A deposit's interest over this many days must cover the Aave round-trip gas. */
  aaveMinYieldDays: number;
  maxBaseGasGwei: number;
  /** swap_usdc_to_eth is offered only while Base ETH is worth less than this. */
  ethSwapBelowUsd: number;
  ethSwapMaxUsd: number;
  ethSwapIntervalMs: number;
  /** The upkeep timer buys ethAutoTopUpUsd of ETH below this ETH value. */
  ethAutoTopUpBelowUsd: number;
  ethAutoTopUpUsd: number;
  lpMaxUsd: number;
  /** Hedera USDC kept out of the LP. */
  lpUsdcReserve: number;
  /** Assumed fee APR of the SaucerSwap V1 USDC-HBAR pool. */
  lpFeeApr: number;
  /** 30-day fee yield of a position must reach this multiple of its add + remove gas. */
  lpYieldToGas: number;
};

export const DEFAULT_LIMITS: Limits = {
  maxSwapUsd: 20,
  minHbarReserve: 5,
  maxPriceDeviation: 0.02,
  maxSwapsPerDay: 4,
  slippage: 0.01,
  stakeIntervalMs: 24 * 3600_000,
  bridgeMaxFeeShare: 0.03,
  baseRunwayDaysForBridge: 3,
  maxSwapGasShare: 0.02,
  maxBridgesPerDay: 1,
  maxCreditBuyUsd: 5,
  maxCreditBuysPerDay: 1,
  creditRunwayDaysToBuy: 7,
  minBaseUsdcAfterBuy: 1,
  aaveMaxDepositUsd: 50,
  aaveDepositRunwayDays: 30,
  aaveWithdrawRunwayDays: 20,
  aaveIntervalMs: 24 * 3600_000,
  aaveMinYieldDays: 30,
  maxBaseGasGwei: 0.05,
  ethSwapBelowUsd: 0.25,
  ethSwapMaxUsd: 1,
  ethSwapIntervalMs: 24 * 3600_000,
  ethAutoTopUpBelowUsd: 0.1,
  ethAutoTopUpUsd: 1,
  lpMaxUsd: 20,
  lpUsdcReserve: 1,
  lpFeeApr: 0.056,
  lpYieldToGas: 2,
};

/**
 * Base USDC never put in Aave and refilled by the 5-min upkeep. Smaller than a max credit order plus its float: a
 * payment the wallet cannot cover asks the upkeep to withdraw what it needs (BaseUpkeep.tick `needUsd`).
 */
export const BASE_USDC_FLOOR_USD = 2;
/**
 * Base USDC kept above the floor by Aave deposits and withdraws, while the auto-withdraw fires only under the floor:
 * without this gap, every sale after a deposit down to the floor would trigger a withdraw whose gas exceeds the yield.
 */
export const AAVE_BUFFER_USD = 2;

/** Base USDC an Aave deposit leaves and a withdraw refills to: `aaveDepositRunwayDays` of spend, at least floor + buffer. */
export const aaveKeepUsd = (spendPerDayUsd: number, l: Limits): number =>
  Math.max(l.aaveDepositRunwayDays * spendPerDayUsd, BASE_USDC_FLOOR_USD + AAVE_BUFFER_USD);
/** Smallest swap_usdc_to_eth. */
const ETH_SWAP_MIN_USD = 0.1;
const LP_YIELD_DAYS = 30;

export type GuardResult = { ok: true } | { ok: false; reason: string };

const no = (reason: string): GuardResult => ({ ok: false, reason });
const fmt = (n: number, d = 4) => Number(n.toFixed(d)).toString();

function priceGuard(s: AgentState, l: Limits): GuardResult | undefined {
  const { chainlinkHbarUsd: cl, saucerHbarUsd: ss } = s.prices;
  if (cl === null) return no("no fresh Chainlink HBAR/USD price");
  if (ss === null) return no("no SaucerSwap price");
  const dev = Math.abs(ss - cl) / cl;
  if (dev > l.maxPriceDeviation) return no(`SaucerSwap ${fmt(ss, 5)} vs Chainlink ${fmt(cl, 5)} deviates ${fmt(dev * 100, 2)}% > ${l.maxPriceDeviation * 100}%`);
  return undefined;
}

export type CreditBuyAllowance = { maxUsd: number; basis: string } | { reason: string };

/** Largest credit buy the guard accepts right now; the agent state text and the guard both read it. */
export function allowedCreditBuyUsd(s: AgentState, l: Limits = DEFAULT_LIMITS): CreditBuyAllowance {
  if (s.compute?.runwayDays == null) return { reason: "compute runway unknown" };
  if (s.base?.usdc == null) return { reason: "Base USDC balance unknown" };
  if (s.counters.creditBuysToday >= l.maxCreditBuysPerDay) {
    return { reason: `${s.counters.creditBuysToday} credit buy today, max ${l.maxCreditBuysPerDay} per UTC day` };
  }
  if (s.compute.runwayDays >= l.creditRunwayDaysToBuy) {
    return { reason: `compute runway ${fmt(s.compute.runwayDays, 1)} days >= ${l.creditRunwayDaysToBuy} days` };
  }
  const room = s.base.usdc - l.minBaseUsdcAfterBuy;
  const maxUsd = Math.floor(Math.min(l.maxCreditBuyUsd, room) * 100 + 1e-6) / 100;
  const basis = `Base USDC ${s.base.usdc.toFixed(2)} - $${l.minBaseUsdcAfterBuy.toFixed(2)} floor, max $${l.maxCreditBuyUsd} per buy`;
  if (maxUsd < CREDIT_MIN_USD) return { reason: `Base USDC ${s.base.usdc.toFixed(2)} leaves under ${CREDIT_MIN_USD} USD to buy above the ${l.minBaseUsdcAfterBuy} USD floor` };
  return { maxUsd, basis };
}

export type ActionAllowance = { min: number; max: number; basis: string } | { reason: string; verdict: "not allowed" | "not worth it" | "not needed" };

const floor2 = (v: number) => Math.floor(v * 100 + 1e-6) / 100;
const ceil2 = (v: number) => Math.ceil(v * 100 - 1e-6) / 100;
const pct = (v: number) => `${fmt(v * 100, 2)}%`;
type Refusal = Extract<ActionAllowance, { reason: string }>;
const notAllowed = (reason: string): Refusal => ({ reason, verdict: "not allowed" });

function swapPrecheck(s: AgentState, l: Limits): ActionAllowance | undefined {
  if (!(l.slippage > 0 && l.slippage <= 0.01)) return notAllowed(`slippage ${l.slippage} outside (0, 1%]`);
  if (!s.hedera) return notAllowed("Hedera balances unknown");
  const p = priceGuard(s, l);
  if (p && !p.ok) return notAllowed(p.reason);
  if (s.counters.swapsToday >= l.maxSwapsPerDay) return notAllowed(`${s.counters.swapsToday} swaps today, max ${l.maxSwapsPerDay}`);
  return undefined;
}

/** HBAR amounts swap_hbar_to_usdc accepts right now; the agent state text and the guard both read it. Bounds are rounded inward to 0.01. */
export function allowedSwapHbarToUsdc(s: AgentState, l: Limits = DEFAULT_LIMITS): ActionAllowance {
  const pre = swapPrecheck(s, l);
  if (pre) return pre;
  const px = s.prices.chainlinkHbarUsd!;
  const fee = s.fees.swap_hbar_to_usdc.hbar;
  const spendable = floor2(s.hedera!.hbar - fee - l.minHbarReserve);
  if (spendable <= 0) return notAllowed(`${fmt(s.hedera!.hbar, 4)} HBAR leaves nothing above the ${l.minHbarReserve} HBAR reserve after the ~${fmt(fee, 3)} HBAR fee`);
  const capHbar = floor2(l.maxSwapUsd / px);
  const max = Math.min(spendable, capHbar);
  const maxWhat = spendable <= capHbar ? `the full ${max.toFixed(2)} HBAR spendable` : `the ${max.toFixed(2)} HBAR max ($${l.maxSwapUsd} per swap)`;
  const min = ceil2(fee / l.maxSwapGasShare);
  if (min > max) return { reason: `fee share ${pct(fee / max)} > ${l.maxSwapGasShare * 100}% even at ${maxWhat}`, verdict: "not worth it" };
  return { min, max, basis: `fee ~${fmt(fee, 3)} HBAR ≤ ${l.maxSwapGasShare * 100}%, reserve ${l.minHbarReserve} HBAR, max $${l.maxSwapUsd} per swap` };
}

/** USDC amounts swap_usdc_to_hbar accepts right now; below the HBAR reserve any fee share is accepted as long as it nets HBAR. */
export function allowedSwapUsdcToHbar(s: AgentState, l: Limits = DEFAULT_LIMITS): ActionAllowance {
  const pre = swapPrecheck(s, l);
  if (pre) return pre;
  const px = s.prices.chainlinkHbarUsd!;
  const fee = s.fees.swap_usdc_to_hbar.hbar;
  const h = s.hedera!;
  if (h.hbar < fee) return notAllowed(`fee ~${fmt(fee, 3)} HBAR exceeds the ${fmt(h.hbar, 4)} HBAR on the account`);
  const held = floor2(h.usdc);
  if (held <= 0) return notAllowed("no USDC on Hedera");
  const max = Math.min(held, l.maxSwapUsd);
  const maxWhat = held <= l.maxSwapUsd ? `the full ${max.toFixed(2)} USDC on Hedera` : `the ${max.toFixed(2)} USDC max per swap`;
  const refill = h.hbar < l.minHbarReserve;
  let min: number;
  let basis: string;
  if (refill) {
    min = ceil2(fee * px);
    if (min / px <= fee) min = Math.round((min + 0.01) * 100) / 100;
    basis = `HBAR below the ${l.minHbarReserve} HBAR reserve: any fee share while it receives more than the ~${fmt(fee, 3)} HBAR fee`;
    if (min > max) return notAllowed(`${maxWhat} buys ~${fmt(max / px, 3)} HBAR, not more than the ~${fmt(fee, 3)} HBAR fee`);
  } else {
    min = ceil2((fee * px) / l.maxSwapGasShare);
    basis = `fee ~${fmt(fee, 3)} HBAR (~$${fmt(fee * px, 3)}) ≤ ${l.maxSwapGasShare * 100}%, max $${l.maxSwapUsd} per swap`;
    if (min > max) return { reason: `fee share ${pct((fee * px) / max)} > ${l.maxSwapGasShare * 100}% even at ${maxWhat}`, verdict: "not worth it" };
  }
  return { min, max, basis };
}

/** USDC amounts bridge_to_base accepts right now; Base runway already counts USDC in flight. */
export function allowedBridgeToBase(s: AgentState, l: Limits = DEFAULT_LIMITS): ActionAllowance {
  if (!s.hedera) return notAllowed("Hedera balances unknown");
  if (!s.bridge) return notAllowed("no bridge quote available");
  if (s.counters.bridgesToday >= l.maxBridgesPerDay) return notAllowed(`${s.counters.bridgesToday} bridge today, max ${l.maxBridgesPerDay} per UTC day`);
  if (s.baseRunwayDays === null) return notAllowed("Base runway unknown");
  const inFlight = s.bridgeInFlightUsdc > 0 ? ` (counting ${fmt(s.bridgeInFlightUsdc, 2)} USDC in flight)` : "";
  if (s.baseRunwayDays >= l.baseRunwayDaysForBridge) {
    return { reason: `Base runway ${fmt(s.baseRunwayDays, 1)} days${inFlight} >= ${l.baseRunwayDaysForBridge} days`, verdict: "not needed" };
  }
  const gasHbar = s.fees.bridge_to_base.hbar;
  const left = s.hedera.hbar - s.bridge.feeHbar - gasHbar;
  if (left < l.minHbarReserve) {
    return notAllowed(`fee ${fmt(s.bridge.feeHbar, 2)} HBAR + ~${fmt(gasHbar, 2)} HBAR gas would leave ${fmt(left, 2)} HBAR, reserve is ${l.minHbarReserve} HBAR`);
  }
  const max = floor2(s.hedera.usdc);
  if (max <= 0) return notAllowed("no USDC on Hedera");
  const fixedUsd = s.bridge.feeUsd + gasHbar * (s.prices.chainlinkHbarUsd ?? 0);
  const fees = `fee ${fmt(s.bridge.feeHbar, 2)} HBAR + ~${fmt(gasHbar, 2)} HBAR gas (~${fmt(fixedUsd, 2)} USD) + 0.5%`;
  if (l.bridgeMaxFeeShare <= BRIDGE_PCT_FEE) return { reason: `the 0.5% fee alone reaches the ${l.bridgeMaxFeeShare * 100}% max`, verdict: "not worth it" };
  const min = ceil2(fixedUsd / (l.bridgeMaxFeeShare - BRIDGE_PCT_FEE));
  if (min > max) {
    const share = bridgeEconomics(max, fixedUsd).feeShare;
    return { reason: `${fees} is ${fmt(share * 100, 1)}% of the full ${fmt(max, 2)} USDC on Hedera, max ${l.bridgeMaxFeeShare * 100}% (minimum ~${fmt(min, 2)} USDC)`, verdict: "not worth it" };
  }
  return { min, max, basis: `${fees} ≤ ${l.bridgeMaxFeeShare * 100}%, Base runway ${fmt(s.baseRunwayDays, 1)} days${inFlight} < ${l.baseRunwayDaysForBridge}` };
}

type BaseCtx = { usdc: number; ethValue: number; ethUsd: number; gasPriceWei: bigint };

/** Shared preconditions of the Base actions: known balances, price and gas; gas price under the max; ETH worth at least `gasUnits` of gas. */
function basePrecheck(s: AgentState, l: Limits, gasUnits: number[], what: string): BaseCtx | Refusal {
  if (s.base?.usdc == null) return notAllowed("Base USDC balance unknown");
  if (s.base.eth == null) return notAllowed("Base ETH balance unknown");
  if (s.ethUsd === null) return notAllowed("no fresh Chainlink ETH/USD price");
  if (!s.baseGas) return notAllowed("Base gas price unknown");
  if (s.baseGas.gasPriceGwei > l.maxBaseGasGwei) return notAllowed(`Base gas price ${fmt(s.baseGas.gasPriceGwei, 4)} gwei > ${l.maxBaseGasGwei} gwei`);
  const gasPriceWei = BigInt(Math.round(s.baseGas.gasPriceGwei * 1e9));
  const ethValue = s.base.eth * s.ethUsd;
  const gasUsd = gasUnits.reduce((t, g) => t + baseTxUsd(g, gasPriceWei, s.ethUsd!), 0);
  if (ethValue < gasUsd) return notAllowed(`no ETH for gas: ETH worth $${fmt(ethValue, 4)} < ~$${fmt(gasUsd, 4)} for the ${what}`);
  return { usdc: s.base.usdc, ethValue, ethUsd: s.ethUsd, gasPriceWei };
}

/** Rejection when `lastAt` is within `intervalMs` of the state time. */
function intervalCheck(s: AgentState, lastAt: string | null, intervalMs: number, what: string): ActionAllowance | undefined {
  const last = lastAt ? Date.parse(lastAt) : NaN;
  if (Number.isFinite(last) && Date.parse(s.at) - last < intervalMs) return notAllowed(`${what} at ${lastAt}; at most one per ${intervalMs / 3600_000} h`);
  return undefined;
}

const aaveFlagsCheck = (f: { active: boolean; frozen: boolean; paused: boolean }): ActionAllowance | undefined =>
  !f.active ? notAllowed("Aave USDC reserve is not active") : f.paused ? notAllowed("Aave USDC reserve is paused") : f.frozen ? notAllowed("Aave USDC reserve is frozen") : undefined;

/** Base USDC under which aave_withdraw is offered: `aaveWithdrawRunwayDays` of spend, at least the floor. */
const withdrawBelowUsd = (s: AgentState, l: Limits) => Math.max(l.aaveWithdrawRunwayDays * s.baseSpendPerDayUsd, BASE_USDC_FLOOR_USD);

/** USD aave_supply accepts right now: Base USDC above 30 days of spend, at most $50, at least the 30-day gas break-even. */
export function allowedAaveDeposit(s: AgentState, l: Limits = DEFAULT_LIMITS): ActionAllowance {
  if (!s.aave) return notAllowed("Aave reserve unknown");
  const flags = aaveFlagsCheck(s.aave.flags);
  if (flags) return flags;
  const b = basePrecheck(s, l, [AAVE_GAS.approve, AAVE_GAS.supply], "approve + supply");
  if ("reason" in b) return b;
  const recent = intervalCheck(s, s.counters.lastAaveSupplyAt, l.aaveIntervalMs, "Aave supply");
  if (recent) return recent;
  const target = aaveKeepUsd(s.baseSpendPerDayUsd, l);
  const targetWhat = `the $${fmt(target, 2)} kept on Base (max of ${l.aaveDepositRunwayDays} days of $${fmt(s.baseSpendPerDayUsd, 4)}/day spend and the $${BASE_USDC_FLOOR_USD} floor + $${AAVE_BUFFER_USD} buffer)`;
  const room = floor2(b.usdc - target);
  if (room <= 0) return { reason: `Base USDC ${fmt(b.usdc, 2)} is not above ${targetWhat}`, verdict: "not needed" };
  const max = Math.min(l.aaveMaxDepositUsd, room);
  const roundTrip = s.baseGas!.aaveRoundTripUsd;
  const min = Math.max(0.01, ceil2(minProfitableDepositUsd(roundTrip, s.aave.apr, l.aaveMinYieldDays)));
  const be = `${l.aaveMinYieldDays}-day interest at ${pct(s.aave.apr)} APR must cover ~$${fmt(roundTrip, 4)} round-trip gas`;
  if (min > max) return { reason: `${be}: needs at least $${fmt(min, 2)}, only $${max.toFixed(2)} above ${targetWhat}`, verdict: "not worth it" };
  return { min, max, basis: `${be}; keeps ${targetWhat}; max $${l.aaveMaxDepositUsd} per deposit` };
}

/** USD aave_withdraw accepts right now: only below 20 days of spend, back to 30 days, capped by the Aave balance. */
export function allowedAaveWithdraw(s: AgentState, l: Limits = DEFAULT_LIMITS): ActionAllowance {
  if (!s.aave) return notAllowed("Aave reserve unknown");
  if (!s.aave.flags.active) return notAllowed("Aave USDC reserve is not active");
  if (s.aave.flags.paused) return notAllowed("Aave USDC reserve is paused");
  const b = basePrecheck(s, l, [AAVE_GAS.withdraw], "withdraw");
  if ("reason" in b) return b;
  if (s.aave.valueUsd < 0.01) return { reason: "nothing supplied to Aave", verdict: "not needed" };
  const recent = intervalCheck(s, s.counters.lastAaveWithdrawAt, l.aaveIntervalMs, "Aave withdraw");
  if (recent) return recent;
  const low = withdrawBelowUsd(s, l);
  if (b.usdc >= low) {
    return { reason: `Base USDC ${fmt(b.usdc, 2)} >= $${fmt(low, 2)} (${l.aaveWithdrawRunwayDays} days of spend, at least the $${BASE_USDC_FLOOR_USD} floor)`, verdict: "not needed" };
  }
  const target = aaveKeepUsd(s.baseSpendPerDayUsd, l);
  const max = Math.min(ceil2(target - b.usdc), ceil2(s.aave.valueUsd));
  return { min: 0.01, max, basis: `Base USDC ${fmt(b.usdc, 2)} < $${fmt(low, 2)}: back to $${fmt(target, 2)} (${l.aaveDepositRunwayDays} days of spend, at least the floor + $${AAVE_BUFFER_USD} buffer), capped by the $${fmt(s.aave.valueUsd, 2)} in Aave` };
}

/** USD swap_usdc_to_eth accepts right now: only while Base ETH is worth less than $0.25, $0.10 to min($1, Base USDC). */
export function allowedEthSwap(s: AgentState, l: Limits = DEFAULT_LIMITS): ActionAllowance {
  if (s.base?.eth != null && s.ethUsd !== null && s.base.eth * s.ethUsd >= l.ethSwapBelowUsd) {
    return { reason: `Base ETH worth $${fmt(s.base.eth * s.ethUsd, 4)} >= $${l.ethSwapBelowUsd}`, verdict: "not needed" };
  }
  const b = basePrecheck(s, l, [ETH_SWAP_GAS.approve, ETH_SWAP_GAS.swap], "approve + swap");
  if ("reason" in b) return b;
  const recent = intervalCheck(s, s.counters.lastEthSwapAt, l.ethSwapIntervalMs, "ETH swap");
  if (recent) return recent;
  const max = floor2(Math.min(l.ethSwapMaxUsd, b.usdc));
  if (max < ETH_SWAP_MIN_USD) return notAllowed(`Base USDC ${fmt(b.usdc, 4)} is below the $${ETH_SWAP_MIN_USD} minimum swap`);
  return { min: ETH_SWAP_MIN_USD, max, basis: `Base ETH worth $${fmt(b.ethValue, 4)} < $${l.ethSwapBelowUsd}, max $${l.ethSwapMaxUsd} per swap, one per ${l.ethSwapIntervalMs / 3600_000} h` };
}

/** USDC (the USDC side) saucerswap_add_liquidity accepts right now; HBAR of the same value goes in with it. */
export function allowedLpAdd(s: AgentState, l: Limits = DEFAULT_LIMITS): ActionAllowance {
  if (!s.hedera) return notAllowed("Hedera balances unknown");
  if (!s.lp) return notAllowed("LP position unknown");
  const cl = s.prices.chainlinkHbarUsd;
  if (cl === null) return notAllowed("no fresh Chainlink HBAR/USD price");
  const px = s.lp.pairHbarUsd;
  const dev = Math.abs(px - cl) / cl;
  if (dev > l.maxPriceDeviation) return notAllowed(`V1 pair ${fmt(px, 5)} vs Chainlink ${fmt(cl, 5)} deviates ${fmt(dev * 100, 2)}% > ${l.maxPriceDeviation * 100}%`);
  const addFee = s.fees.lp_add.hbar;
  const usdcRoom = floor2(s.hedera.usdc - l.lpUsdcReserve);
  if (usdcRoom <= 0) return notAllowed(`${fmt(s.hedera.usdc, 2)} USDC on Hedera leaves nothing above the ${l.lpUsdcReserve} USDC reserve`);
  const hbarRoom = s.hedera.hbar - addFee - l.minHbarReserve;
  if (hbarRoom <= 0) return notAllowed(`${fmt(s.hedera.hbar, 2)} HBAR leaves nothing above the ${l.minHbarReserve} HBAR reserve after the ~${fmt(addFee, 3)} HBAR fee`);
  const max = Math.min(l.lpMaxUsd, usdcRoom, floor2(hbarRoom * px));
  const gasUsd = (addFee + s.fees.lp_remove.hbar) * cl;
  // Both sides earn fees: a position of `usd` USDC is worth 2 * usd.
  const yieldPerUsd = (l.lpFeeApr * LP_YIELD_DAYS * 2) / 365;
  const min = ceil2((l.lpYieldToGas * gasUsd) / yieldPerUsd);
  const why = `${LP_YIELD_DAYS}-day fees at ${pct(l.lpFeeApr)} APR must reach ${l.lpYieldToGas}x the ~$${fmt(gasUsd, 3)} add + remove gas`;
  if (min > max) return { reason: `${why}: needs at least ${fmt(min, 2)} USDC, at most ${max.toFixed(2)} USDC available`, verdict: "not worth it" };
  return { min, max, basis: `${why}; reserves ${l.lpUsdcReserve} USDC and ${l.minHbarReserve} HBAR; max $${l.lpMaxUsd}` };
}

/** Share of the LP tokens saucerswap_remove_liquidity accepts right now. */
export function allowedLpRemove(s: AgentState, l: Limits = DEFAULT_LIMITS): ActionAllowance {
  if (!s.lp) return notAllowed("LP position unknown");
  if (!s.hedera) return notAllowed("Hedera balances unknown");
  if (BigInt(s.lp.lpAtomic) <= 0n) return notAllowed("no LP position");
  const fee = s.fees.lp_remove.hbar;
  if (s.hedera.hbar < fee) return notAllowed(`fee ~${fmt(fee, 3)} HBAR exceeds the ${fmt(s.hedera.hbar, 4)} HBAR on the account`);
  return { min: 0.01, max: 1, basis: `position ${fmt(s.lp.usdc, 2)} USDC + ${fmt(s.lp.hbar, 2)} HBAR (~$${fmt(s.lp.valueUsd, 2)}, basis $${fmt(s.lp.basisUsd, 2)})` };
}

/** "allowed now for A to B unit (basis)" or "<verdict> now: <reason>"; shared by the state text and guard rejections. */
export function allowanceText(a: ActionAllowance, unit: string): string {
  return "reason" in a ? `${a.verdict} now: ${a.reason}` : `allowed now for ${a.min.toFixed(2)} to ${a.max.toFixed(2)} ${unit} (${a.basis})`;
}


function rangeCheck(v: number, al: ActionAllowance, unit: string): GuardResult {
  if (!(Number.isFinite(v) && v > 0)) return no("amount must be positive");
  if ("reason" in al) return no(al.reason);
  if (v >= al.min && v <= al.max) return { ok: true };
  const why = v < al.min ? `${fmt(v, 4)} ${unit} is below the ${al.min.toFixed(2)} ${unit} minimum` : `${fmt(v, 4)} ${unit} exceeds the ${al.max.toFixed(2)} ${unit} maximum`;
  return no(`${why}; ${allowanceText(al, unit)}`);
}

export function checkAction(a: Action, s: AgentState, l: Limits = DEFAULT_LIMITS, now = Date.now()): GuardResult {
  switch (a.type) {
    case "hold":
      return { ok: true };
    case "buy_compute_credits": {
      if (!(Number.isFinite(a.usd) && a.usd > 0)) return no("amount must be positive");
      if (a.usd < CREDIT_MIN_USD) return no(`${a.usd} USD is below the endpoint minimum ${CREDIT_MIN_USD} USD`);
      if (a.usd > l.maxCreditBuyUsd) return no(`buy of ${fmt(a.usd, 2)} USD exceeds max ${l.maxCreditBuyUsd} USD`);
      const allowed = allowedCreditBuyUsd(s, l);
      if ("reason" in allowed) return no(allowed.reason);
      if (a.usd > allowed.maxUsd) return no(`buy of ${fmt(a.usd, 2)} USD exceeds the ${fmt(allowed.maxUsd, 2)} USD allowed now (${allowed.basis})`);
      return { ok: true };
    }
    case "stake_hbar": {
      if (!Number.isInteger(a.nodeId) || !s.nodes.some((n) => n.nodeId === a.nodeId)) return no(`node ${a.nodeId} is not in the network node list`);
      if (!s.staking) return no("staking status unknown");
      if (s.staking.stakedNodeId === a.nodeId) return no(`already staked to node ${a.nodeId}`);
      const last = s.counters.lastStakeAt ? Date.parse(s.counters.lastStakeAt) : NaN;
      if (Number.isFinite(last) && now - last < l.stakeIntervalMs) return no(`staking already changed at ${s.counters.lastStakeAt}; at most once per day`);
      return { ok: true };
    }
    case "swap_hbar_to_usdc": {
      if (!(Number.isFinite(a.hbar) && a.hbar > 0)) return no("amount must be positive");
      const al = allowedSwapHbarToUsdc(s, l);
      if ("reason" in al) return no(al.reason);
      if (a.hbar >= al.min && a.hbar <= al.max) return { ok: true };
      const px = s.prices.chainlinkHbarUsd!;
      const fee = s.fees.swap_hbar_to_usdc.hbar;
      const usd = a.hbar * px;
      let why: string;
      if (a.hbar < al.min) why = `swap fee ~${fmt(fee, 3)} HBAR is ${pct(fee / a.hbar)} of the ${fmt(a.hbar, 4)} HBAR swap, max ${l.maxSwapGasShare * 100}%`;
      else if (usd > l.maxSwapUsd) why = `swap of ${fmt(usd, 2)} USD exceeds max ${l.maxSwapUsd} USD`;
      else why = `would leave ${fmt(s.hedera!.hbar - a.hbar - fee, 2)} HBAR after the fee, reserve is ${l.minHbarReserve} HBAR`;
      return no(`${why}; ${allowanceText(al, "HBAR")}`);
    }
    case "swap_usdc_to_hbar": {
      if (!(Number.isFinite(a.usdc) && a.usdc > 0)) return no("amount must be positive");
      const al = allowedSwapUsdcToHbar(s, l);
      if ("reason" in al) return no(al.reason);
      if (a.usdc >= al.min && a.usdc <= al.max) return { ok: true };
      const px = s.prices.chainlinkHbarUsd!;
      const fee = s.fees.swap_usdc_to_hbar.hbar;
      const feeUsd = fee * px;
      let why: string;
      if (a.usdc < al.min) {
        why = s.hedera!.hbar < l.minHbarReserve
          ? `would receive ~${fmt(a.usdc / px, 3)} HBAR for a fee of ~${fmt(fee, 3)} HBAR`
          : `swap fee ~${fmt(fee, 3)} HBAR (~${fmt(feeUsd, 3)} USD) is ${fmt((feeUsd / a.usdc) * 100, 1)}% of the ${fmt(a.usdc, 2)} USD swap, max ${l.maxSwapGasShare * 100}% (minimum swap ~${fmt(al.min, 2)} USD)`;
      } else if (a.usdc > l.maxSwapUsd) why = `swap of ${fmt(a.usdc, 2)} USD exceeds max ${l.maxSwapUsd} USD`;
      else why = `only ${fmt(s.hedera!.usdc, 6)} USDC on Hedera`;
      return no(`${why}; ${allowanceText(al, "USDC")}`);
    }
    case "aave_supply":
      return rangeCheck(a.usd, allowedAaveDeposit(s, l), "USD");
    case "aave_withdraw":
      return rangeCheck(a.usd, allowedAaveWithdraw(s, l), "USD");
    case "swap_usdc_to_eth":
      return rangeCheck(a.usd, allowedEthSwap(s, l), "USD");
    case "saucerswap_add_liquidity":
      return rangeCheck(a.usd, allowedLpAdd(s, l), "USDC");
    case "saucerswap_remove_liquidity":
      return rangeCheck(a.share, allowedLpRemove(s, l), "share");
    case "bridge_to_base": {
      if (!(Number.isFinite(a.usdc) && a.usdc > 0)) return no("amount must be positive");
      const al = allowedBridgeToBase(s, l);
      if ("reason" in al) return no(al.reason);
      if (a.usdc >= al.min && a.usdc <= al.max) return { ok: true };
      let why: string;
      if (a.usdc > al.max) why = `only ${fmt(s.hedera!.usdc, 6)} USDC on Hedera`;
      else {
        const gasHbar = s.fees.bridge_to_base.hbar;
        const fixedUsd = s.bridge!.feeUsd + gasHbar * (s.prices.chainlinkHbarUsd ?? 0);
        const share = bridgeEconomics(a.usdc, fixedUsd).feeShare;
        why = `fee ${fmt(s.bridge!.feeHbar, 2)} HBAR + ~${fmt(gasHbar, 2)} HBAR gas (~${fmt(fixedUsd, 2)} USD) + 0.5% is ${fmt(share * 100, 1)}% of ${fmt(a.usdc, 2)} USDC, max ${l.bridgeMaxFeeShare * 100}% (minimum ~${fmt(al.min, 2)} USDC)`;
      }
      return no(`${why}; ${allowanceText(al, "USDC")}`);
    }
  }
}
