import type { ActionFees, FeeAction } from "../../src/agent/fees.js";
import type { AgentState } from "../../src/agent/state.js";

export function fees(hbar: Partial<Record<FeeAction, number>> = {}): ActionFees {
  const est = (h: number) => ({ hbar: h, gas: 0, gasSource: "default" as const });
  return {
    gasPriceTinybar: 181,
    approveHbar: 1.06,
    swap_hbar_to_usdc: est(hbar.swap_hbar_to_usdc ?? 0.35),
    swap_usdc_to_hbar: est(hbar.swap_usdc_to_hbar ?? 0.35),
    bridge_to_base: est(hbar.bridge_to_base ?? 1),
    lp_add: est(hbar.lp_add ?? 1.5),
    lp_remove: est(hbar.lp_remove ?? 1.6),
  };
}

export function aave(over: Partial<NonNullable<AgentState["aave"]>> = {}): NonNullable<AgentState["aave"]> {
  return { principalUsd: 20, valueUsd: 20.1, earnedUsd: 0.1, apr: 0.029, flags: { active: true, frozen: false, paused: false }, ...over };
}

export function lp(over: Partial<NonNullable<AgentState["lp"]>> = {}): NonNullable<AgentState["lp"]> {
  return { lpAtomic: "0", usdc: 0, hbar: 0, valueUsd: 0, basisUsd: 0, pairHbarUsd: 0.0501, associated: false, ...over };
}

export function state(over: Partial<AgentState> = {}): AgentState {
  return {
    at: "2026-12-04T12:00:00.000Z",
    env: "mainnet",
    account: "0.0.10976418",
    hedera: { hbar: 100, usdc: 30 },
    base: { usdc: 5, eth: 0.001 },
    pnl24h: { revenueUsd: 1, upstreamUsd: 0.5, inferenceUsd: 0.1, otherCostsUsd: 0, gasUsd: 0.05, netUsd: 0.35 },
    avgDailyBaseSpendUsd: 0.6,
    bridgeInFlightUsdc: 0,
    baseRunwayDays: 8.3,
    prices: { chainlinkHbarUsd: 0.05, chainlinkUpdatedAt: "2026-12-04T11:00:00.000Z", saucerHbarUsd: 0.0501, deviation: 0.002 },
    staking: { stakedNodeId: null, pendingRewardHbar: 0, declineReward: false, stakePeriodStart: null },
    stakingFacts: null,
    nodes: [
      { nodeId: 3, description: "a", rewardRateStart: 4961, stakeHbar: 1, minStakeHbar: 0, maxStakeHbar: 2 },
      { nodeId: 5, description: "b", rewardRateStart: 4404, stakeHbar: 1, minStakeHbar: 0, maxStakeHbar: 2 },
    ],
    bestNodeId: 3,
    bridge: { amountUsdc: 10, feeHbar: 61.3, feeUsd: 3.07, feeShare: 0.312, at: "2026-12-04T12:00:00.000Z" },
    fees: fees(),
    compute: null,
    baseSpendPerDayUsd: 0.6,
    ethUsd: 3000,
    baseGas: { gasPriceGwei: 0.006, aaveRoundTripUsd: 0.02, ethSwapUsd: 0.01 },
    aave: null,
    lp: null,
    counters: { swapsToday: 0, bridgesToday: 0, creditBuysToday: 0, lastStakeAt: null, lastAaveSupplyAt: null, lastAaveWithdrawAt: null, lastEthSwapAt: null },
    errors: [],
    ...over,
  };
}
