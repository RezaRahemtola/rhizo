import { BRIDGE_PCT_FEE, bridgeEconomics } from "../treasury/bridge.js";
import type { Action } from "./actions.js";
import { CREDIT_MIN_USD } from "../tee/credits.js";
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
    case "swap_hbar_to_usdc":
    case "swap_usdc_to_hbar": {
      if (!(l.slippage > 0 && l.slippage <= 0.01)) return no(`slippage ${l.slippage} outside (0, 1%]`);
      const amount = a.type === "swap_hbar_to_usdc" ? a.hbar : a.usdc;
      if (!(Number.isFinite(amount) && amount > 0)) return no("amount must be positive");
      if (!s.hedera) return no("Hedera balances unknown");
      const p = priceGuard(s, l);
      if (p) return p;
      if (s.counters.swapsToday >= l.maxSwapsPerDay) return no(`${s.counters.swapsToday} swaps today, max ${l.maxSwapsPerDay}`);
      const usd = a.type === "swap_hbar_to_usdc" ? amount * s.prices.chainlinkHbarUsd! : amount;
      if (usd > l.maxSwapUsd) return no(`swap of ${fmt(usd, 2)} USD exceeds max ${l.maxSwapUsd} USD`);
      const px = s.prices.chainlinkHbarUsd!;
      const feeHbar = s.fees[a.type].hbar;
      const feeUsd = feeHbar * px;
      if (s.hedera.hbar < feeHbar) return no(`fee ~${fmt(feeHbar, 3)} HBAR exceeds the ${fmt(s.hedera.hbar, 4)} HBAR on the account`);
      const refill = a.type === "swap_usdc_to_hbar" && s.hedera.hbar < l.minHbarReserve;
      if (refill) {
        // Below the reserve, buying HBAR is how gas keeps getting paid: only require that it nets HBAR.
        const received = amount / px;
        if (received <= feeHbar) return no(`would receive ~${fmt(received, 3)} HBAR for a fee of ~${fmt(feeHbar, 3)} HBAR`);
      } else if (feeUsd > usd * l.maxSwapGasShare) {
        return no(
          `swap fee ~${fmt(feeHbar, 3)} HBAR (~${fmt(feeUsd, 3)} USD) is ${fmt((feeUsd / usd) * 100, 1)}% of the ${fmt(usd, 2)} USD swap, max ${l.maxSwapGasShare * 100}% (minimum swap ~${fmt(feeUsd / l.maxSwapGasShare, 2)} USD)`,
        );
      }
      if (a.type === "swap_hbar_to_usdc") {
        const left = s.hedera.hbar - amount - feeHbar;
        if (left < l.minHbarReserve) return no(`would leave ${fmt(left, 2)} HBAR after the fee, reserve is ${l.minHbarReserve} HBAR`);
      } else if (amount > s.hedera.usdc) {
        return no(`only ${fmt(s.hedera.usdc, 6)} USDC on Hedera`);
      }
      return { ok: true };
    }
    case "bridge_to_base": {
      if (!(Number.isFinite(a.usdc) && a.usdc > 0)) return no("amount must be positive");
      if (!s.hedera) return no("Hedera balances unknown");
      if (!s.bridge) return no("no bridge quote available");
      if (s.counters.bridgesToday >= l.maxBridgesPerDay) return no(`${s.counters.bridgesToday} bridge today, max ${l.maxBridgesPerDay} per UTC day`);
      if (a.usdc > s.hedera.usdc) return no(`only ${fmt(s.hedera.usdc, 6)} USDC on Hedera`);
      const gasHbar = s.fees.bridge_to_base.hbar;
      const fixedUsd = s.bridge.feeUsd + gasHbar * (s.prices.chainlinkHbarUsd ?? 0);
      const share = bridgeEconomics(a.usdc, fixedUsd).feeShare;
      if (share > l.bridgeMaxFeeShare) {
        const min = l.bridgeMaxFeeShare > BRIDGE_PCT_FEE ? ` (minimum ~${fmt(fixedUsd / (l.bridgeMaxFeeShare - BRIDGE_PCT_FEE), 0)} USDC)` : "";
        return no(`fee ${fmt(s.bridge.feeHbar, 2)} HBAR + ~${fmt(gasHbar, 2)} HBAR gas (~${fmt(fixedUsd, 2)} USD) + 0.5% is ${fmt(share * 100, 1)}% of ${fmt(a.usdc, 2)} USDC, max ${l.bridgeMaxFeeShare * 100}%${min}`);
      }
      if (s.baseRunwayDays === null) return no("Base runway unknown");
      const inFlight = s.bridgeInFlightUsdc > 0 ? ` (counting ${fmt(s.bridgeInFlightUsdc, 2)} USDC in flight)` : "";
      if (s.baseRunwayDays >= l.baseRunwayDaysForBridge) return no(`Base runway ${fmt(s.baseRunwayDays, 1)} days${inFlight} >= ${l.baseRunwayDaysForBridge} days`);
      const left = s.hedera.hbar - s.bridge.feeHbar - gasHbar;
      if (left < l.minHbarReserve) {
        return no(`fee ${fmt(s.bridge.feeHbar, 2)} HBAR + ~${fmt(gasHbar, 2)} HBAR gas would leave ${fmt(left, 2)} HBAR, reserve is ${l.minHbarReserve} HBAR`);
      }
      return { ok: true };
    }
  }
}
