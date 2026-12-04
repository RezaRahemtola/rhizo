import { earningNodes, type AccountInfo, type NodeInfo, type RewardPayout, type StakeNetwork } from "./mirror.js";

export const DEFAULT_STAKE_CHANGE_FEE_HBAR = 0.0046;
/** Rewards are paid for at most this many periods; older unclaimed ones lapse. */
export const MAX_REWARD_PERIODS = 365;
const LAPSE_WARNING_DAYS = 300;
const DAY_MS = 24 * 3600_000;
const TINYBAR = 1e8;

export type NodeFacts = {
  nodeId: number;
  description: string;
  rateTinybar: number;
  yearlyPct: number;
  stakeHbar: number;
  minStakeHbar: number;
  maxStakeHbar: number;
  belowMin: boolean;
  aboveMax: boolean;
};

export type StakingFacts = {
  hbar: number;
  hbarUsd: number | null;
  stakedNodeId: number | null;
  /** Null when the node list could not be read. */
  inAddressBook: boolean | null;
  node: NodeFacts | null;
  declineReward: boolean;
  stakePeriodStart: string | null;
  /** First full UTC period after a staking change; null when not applicable or unknown. */
  eligibleFrom: string | null;
  earning: boolean;
  pendingRewardHbar: number;
  lastReward: RewardPayout | null;
  daysSincePeriodStart: number | null;
  daysLeftBeforeLapse: number | null;
  network: StakeNetwork | null;
  candidates: NodeFacts[];
  best: NodeFacts | null;
  /** Reward per day and per year at the current balance for the node now staked to (0 when it earns nothing). */
  current: { dailyHbar: number; yearlyHbar: number; yearlyUsd: number | null };
  bestYearly: { yearlyHbar: number; yearlyUsd: number | null } | null;
  changeFeeHbar: number;
  changeFeeIsFallback: boolean;
  /** Start of the next UTC day: where eligibility would restart after a change. */
  nextEligibleFrom: string;
  /** Switch to the best node; null when there is no gain or no best node. */
  breakevenDays: number | null;
  warnings: string[];
};

export type StakingInput = {
  account: AccountInfo;
  nodes: NodeInfo[] | undefined;
  network: StakeNetwork | undefined;
  lastReward: RewardPayout | null | undefined;
  changeFeeHbar: number | null | undefined;
  hbarUsd: number | null;
  now: number;
};

export const yearlyPct = (rateTinybar: number) => (rateTinybar * 365) / TINYBAR * 100;

export function nodeFacts(n: NodeInfo): NodeFacts {
  return {
    nodeId: n.nodeId,
    description: n.description,
    rateTinybar: n.rewardRateStart,
    yearlyPct: yearlyPct(n.rewardRateStart),
    stakeHbar: n.stakeHbar,
    minStakeHbar: n.minStakeHbar,
    maxStakeHbar: n.maxStakeHbar,
    belowMin: n.stakeHbar < n.minStakeHbar,
    aboveMax: n.maxStakeHbar > 0 && n.stakeHbar > n.maxStakeHbar,
  };
}

const round = (v: number, d: number) => Math.round(v * 10 ** d) / 10 ** d;

export function stakingFacts(i: StakingInput): StakingFacts {
  const { account: a, now } = i;
  const warnings: string[] = [];
  const staked = a.stakedNodeId !== null;
  const raw = i.nodes?.find((n) => n.nodeId === a.stakedNodeId);
  const inAddressBook = i.nodes === undefined || !staked ? null : !!raw;
  const node = raw ? nodeFacts(raw) : null;

  const periodStartMs = a.stakePeriodStart ? Date.parse(a.stakePeriodStart) : NaN;
  // stake_period_start also moves to the period of the latest reward, so it only means "staking changed" when no payout came after it.
  const rewardedSince = !!i.lastReward && Date.parse(i.lastReward.at) >= periodStartMs;
  const eligibleMs = staked && Number.isFinite(periodStartMs) && !rewardedSince ? periodStartMs + DAY_MS : NaN;
  const waiting = Number.isFinite(eligibleMs) && now < eligibleMs;

  const nodeEarns = !!node && !node.belowMin;
  const earning = staked && nodeEarns && !a.declineReward && !waiting;
  const rate = node && nodeEarns && !a.declineReward ? node.rateTinybar : 0;
  const dailyHbar = (a.hbar * rate) / TINYBAR;
  const usd = (h: number) => (i.hbarUsd === null ? null : round(h * i.hbarUsd, 4));

  const candidates = (() => {
    const ok = new Set(earningNodes(i.nodes ?? []).map((n) => n.nodeId));
    return [...(i.nodes ?? [])]
      .sort((x, y) => Number(ok.has(y.nodeId)) - Number(ok.has(x.nodeId)) || y.rewardRateStart - x.rewardRateStart || x.stakeHbar - y.stakeHbar)
      .slice(0, 5)
      .map(nodeFacts);
  })();
  const best = candidates.find((c) => !c.belowMin && !c.aboveMax) ?? null;
  const bestDaily = best ? (a.hbar * best.rateTinybar) / TINYBAR : 0;

  const changeFeeIsFallback = !(i.changeFeeHbar && i.changeFeeHbar > 0);
  const changeFeeHbar = changeFeeIsFallback ? DEFAULT_STAKE_CHANGE_FEE_HBAR : i.changeFeeHbar!;
  const nextDay = new Date(now);
  nextDay.setUTCHours(24, 0, 0, 0);

  // A change forfeits the reward of the day it happens in; the pending reward is paid out.
  const gain = bestDaily - dailyHbar;
  const breakevenDays = best && best.nodeId !== a.stakedNodeId && gain > 0 ? round((changeFeeHbar + dailyHbar) / gain, 1) : null;

  const daysSince = staked && Number.isFinite(periodStartMs) ? Math.floor((now - periodStartMs) / DAY_MS) : null;
  const daysLeft = daysSince === null ? null : Math.max(0, MAX_REWARD_PERIODS - daysSince);

  if (!staked) warnings.push("account is not staked: earning nothing");
  if (staked && inAddressBook === false) warnings.push(`node ${a.stakedNodeId} is no longer in the address book: earning nothing`);
  if (node?.belowMin) warnings.push(`node ${node.nodeId} is below min stake: earning nothing`);
  if (node?.aboveMax) warnings.push(`node ${node.nodeId} is above max stake: its reward rate is diluted`);
  if (staked && a.declineReward) warnings.push("decline_reward is set: earning nothing");
  if (waiting) warnings.push(`not yet eligible: first rewards come from the full UTC period starting ${new Date(eligibleMs).toISOString()}`);
  if (a.pendingRewardHbar > 0 && daysSince !== null && daysSince >= LAPSE_WARNING_DAYS) {
    warnings.push(`rewards pending for ${daysSince} days, they lapse after ${MAX_REWARD_PERIODS}`);
  }

  return {
    hbar: a.hbar,
    hbarUsd: i.hbarUsd,
    stakedNodeId: a.stakedNodeId,
    inAddressBook,
    node,
    declineReward: a.declineReward,
    stakePeriodStart: a.stakePeriodStart,
    eligibleFrom: Number.isFinite(eligibleMs) ? new Date(eligibleMs).toISOString() : null,
    earning,
    pendingRewardHbar: a.pendingRewardHbar,
    lastReward: i.lastReward ?? null,
    daysSincePeriodStart: daysSince,
    daysLeftBeforeLapse: daysLeft,
    network: i.network ?? null,
    candidates,
    best,
    current: { dailyHbar: round(dailyHbar, 6), yearlyHbar: round(dailyHbar * 365, 4), yearlyUsd: usd(dailyHbar * 365) },
    bestYearly: best ? { yearlyHbar: round(bestDaily * 365, 4), yearlyUsd: usd(bestDaily * 365) } : null,
    changeFeeHbar,
    changeFeeIsFallback,
    nextEligibleFrom: nextDay.toISOString(),
    breakevenDays,
    warnings,
  };
}
