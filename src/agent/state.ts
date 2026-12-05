import type { Env } from "../config.js";
import type { ActionFees } from "./fees.js";
import type { BridgeQuote } from "../treasury/bridge.js";
import type { NodeInfo } from "../treasury/mirror.js";
import type { StakingFacts } from "../treasury/staking.js";
import type { Compute } from "../compute/aleph.js";
import type { ReserveFlags } from "../base/aave.js";

export type AgentState = {
  at: string;
  env: Env;
  account: string;
  /** Null when the mirror read failed. */
  hedera: { hbar: number; usdc: number } | null;
  base: { usdc: number | null; eth: number | null } | null;
  /** Last 24 h from the ledger; customer and owner traffic together. */
  pnl24h: { revenueUsd: number; upstreamUsd: number; inferenceUsd: number; otherCostsUsd: number; gasUsd: number | null; netUsd: number };
  /** Upstream spend on Base (sales and agent reasoning) averaged over 3 days. */
  avgDailyBaseSpendUsd: number;
  /** USDC bridged to Base in the last BRIDGE_IN_FLIGHT_MS, net of the 0.5% fee; counted as on Base. */
  bridgeInFlightUsdc: number;
  /** (Base USDC + bridgeInFlightUsdc) / avgDailyBaseSpendUsd; null without spend or Base balance. */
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
  /** Expected Hedera fee per action. */
  fees: ActionFees;
  /** Aleph credits of the TEE's VM owner; null outside the TEE or when the read failed. */
  compute: Compute | null;
  /** Every Base USDC outflow over the last 7 days, per day. */
  baseSpendPerDayUsd: number;
  /** Chainlink ETH/USD on Base; null when the read failed. */
  ethUsd: number | null;
  /** Base gas price and the USD gas of the Aave round trip (approve + supply + withdraw) and of the ETH swap (approve + swap). */
  baseGas: { gasPriceGwei: number; aaveRoundTripUsd: number; ethSwapUsd: number } | null;
  /** Aave v3 USDC on Base; null when the read failed. */
  aave: { principalUsd: number; valueUsd: number; earnedUsd: number; apr: number; flags: ReserveFlags } | null;
  /** SaucerSwap V1 USDC-HBAR position; usdc and hbar are its pro-rata share of the reserves. Null when the read failed. */
  lp: { lpAtomic: string; usdc: number; hbar: number; valueUsd: number; basisUsd: number; pairHbarUsd: number; associated: boolean } | null;
  counters: {
    swapsToday: number;
    bridgesToday: number;
    creditBuysToday: number;
    lastStakeAt: string | null;
    lastAaveSupplyAt: string | null;
    lastAaveWithdrawAt: string | null;
    lastEthSwapAt: string | null;
  };
  /** Observation failures, shown to the model. */
  errors: string[];
};
