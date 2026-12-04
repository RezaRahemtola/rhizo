import type { AgentState } from "../../src/agent/state.js";

export function state(over: Partial<AgentState> = {}): AgentState {
  return {
    at: "2026-12-04T12:00:00.000Z",
    account: "0.0.10976418",
    hedera: { hbar: 100, usdc: 30 },
    base: { usdc: 5, eth: 0.001 },
    pnl24h: { revenueUsd: 1, upstreamUsd: 0.5, inferenceUsd: 0.1, otherCostsUsd: 0, gasUsd: 0.05, netUsd: 0.35 },
    avgDailyBaseSpendUsd: 0.6,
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
    swapGasHbar: 0.35,
    counters: { swapsToday: 0, lastStakeAt: null },
    errors: [],
    ...over,
  };
}
