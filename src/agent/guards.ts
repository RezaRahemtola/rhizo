import { bridgeEconomics } from "../treasury/bridge.js";
import type { Action } from "./actions.js";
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
  /** Largest estimated swap gas / swap value. */
  maxSwapGasShare: number;
};

export const DEFAULT_LIMITS: Limits = {
  maxSwapUsd: 20,
  minHbarReserve: 15,
  maxPriceDeviation: 0.02,
  maxSwapsPerDay: 4,
  slippage: 0.01,
  stakeIntervalMs: 24 * 3600_000,
  bridgeMaxFeeShare: 0.03,
  baseRunwayDaysForBridge: 3,
  maxSwapGasShare: 0.02,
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

export function checkAction(a: Action, s: AgentState, l: Limits = DEFAULT_LIMITS, now = Date.now()): GuardResult {
  switch (a.type) {
    case "hold":
      return { ok: true };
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
      const gasUsd = s.swapGasHbar * s.prices.chainlinkHbarUsd!;
      if (gasUsd > usd * l.maxSwapGasShare) {
        return no(
          `swap gas ~${fmt(s.swapGasHbar, 3)} HBAR (~${fmt(gasUsd, 3)} USD) is ${fmt((gasUsd / usd) * 100, 1)}% of the ${fmt(usd, 2)} USD swap, max ${l.maxSwapGasShare * 100}% (minimum swap ~${fmt(gasUsd / l.maxSwapGasShare, 2)} USD)`,
        );
      }
      if (a.type === "swap_hbar_to_usdc") {
        if (s.hedera.hbar - amount < l.minHbarReserve) {
          return no(`would leave ${fmt(s.hedera.hbar - amount, 2)} HBAR, reserve is ${l.minHbarReserve} HBAR`);
        }
      } else if (amount > s.hedera.usdc) {
        return no(`only ${fmt(s.hedera.usdc, 6)} USDC on Hedera`);
      }
      return { ok: true };
    }
    case "bridge_to_base": {
      if (!s.bridge) return no("evaluation only: no bridge quote available");
      const share = bridgeEconomics(a.usdc, s.bridge.feeUsd).feeShare;
      const runway = s.baseRunwayDays === null ? "unknown" : `${fmt(s.baseRunwayDays, 1)} days`;
      const econ =
        share > l.bridgeMaxFeeShare
          ? `fee share ${fmt(share * 100, 1)}% > ${l.bridgeMaxFeeShare * 100}%`
          : s.baseRunwayDays !== null && s.baseRunwayDays >= l.baseRunwayDaysForBridge
            ? `Base runway ${runway} >= ${l.baseRunwayDaysForBridge} days`
            : `economics pass (fee share ${fmt(share * 100, 1)}%, runway ${runway})`;
      return no(`evaluation only, bridge execution is disabled: ${econ}`);
    }
  }
}
