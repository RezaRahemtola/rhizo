import { BRIDGE_PCT_FEE, bridgeEconomics } from "../treasury/bridge.js";
import type { Action } from "./actions.js";
import { CREDIT_MIN_USD } from "../compute/aleph.js";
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
};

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
const notAllowed = (reason: string): ActionAllowance => ({ reason, verdict: "not allowed" });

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

/** "allowed now for A to B unit (basis)" or "<verdict> now: <reason>"; shared by the state text and guard rejections. */
export function allowanceText(a: ActionAllowance, unit: string): string {
  return "reason" in a ? `${a.verdict} now: ${a.reason}` : `allowed now for ${a.min.toFixed(2)} to ${a.max.toFixed(2)} ${unit} (${a.basis})`;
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
