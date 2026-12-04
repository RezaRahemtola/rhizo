import type { BridgeQuote } from "../treasury/bridge.js";
import type { NodeInfo } from "../treasury/mirror.js";
import type { StakingFacts } from "../treasury/staking.js";

export type AgentState = {
  at: string;
  account: string;
  /** Null when the mirror read failed. */
  hedera: { hbar: number; usdc: number } | null;
  base: { usdc: number | null; eth: number | null } | null;
  /** Last 24 h from the ledger; customer and owner traffic together. */
  pnl24h: { revenueUsd: number; upstreamUsd: number; inferenceUsd: number; otherCostsUsd: number; gasUsd: number | null; netUsd: number };
  /** Upstream spend on Base (sales and agent reasoning) averaged over 3 days. */
  avgDailyBaseSpendUsd: number;
  /** Base USDC / avgDailyBaseSpendUsd; null without spend or balance. */
  baseRunwayDays: number | null;
  prices: {
    chainlinkHbarUsd: number | null;
    chainlinkUpdatedAt: string | null;
    /** SaucerSwap pool mid price, USDC counted at 1 USD. */
    saucerHbarUsd: number | null;
    /** |saucer - chainlink| / chainlink. */
    deviation: number | null;
  };
  staking: { stakedNodeId: number | null; pendingRewardHbar: number; declineReward: boolean; stakePeriodStart: string | null } | null;
  /** Computed staking facts for the prompt; null when the account read failed. */
  stakingFacts: StakingFacts | null;
  nodes: NodeInfo[];
  bestNodeId: number | null;
  bridge: BridgeQuote | null;
  /** Expected Hedera fee of one SaucerSwap swap, in HBAR. */
  swapGasHbar: number;
  counters: { swapsToday: number; lastStakeAt: string | null };
  /** Observation failures, shown to the model. */
  errors: string[];
};
