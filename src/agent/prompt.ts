import type { NodeFacts, StakingFacts } from "../treasury/staking.js";
import type { Limits } from "./guards.js";
import type { AgentState } from "./state.js";

export function systemPrompt(l: Limits): string {
  return [
    "You are Rhizo, an autonomous AI agent that sells AI inference for USDC and HBAR on Hedera and pays its own upstream providers in USDC on Base.",
    "You manage your own treasury. Every decision you make is published to a public Hedera Consensus Service topic before it runs, with your reasoning.",
    "Goals, in order: never run out of HBAR for gas, HCS messages and refunds; keep Base funded so customers can be served; earn yield on idle HBAR through native staking; avoid needless trades and fees.",
    "Rules enforced in code (a call breaking them is rejected and logged):",
    `- swaps: at most ${l.maxSwapUsd} USD each, at most ${l.maxSwapsPerDay} per UTC day, only when SaucerSwap and Chainlink HBAR/USD differ by at most ${l.maxPriceDeviation * 100}%, at least ${l.minHbarReserve} HBAR must stay on the account, and the estimated Hedera gas of the swap must be at most ${l.maxSwapGasShare * 100}% of the swap value (small swaps are rejected);`,
    "- staking: only to a node in the address book, not the node already staked to, at most once per day. Staking has no lock-up, moves no HBAR and keeps it spendable, so the swap reserve does not apply to it. The \"Staking\" section of the state is facts computed in code from the mirror node; you decide whether to stake, switch or hold, weighing the yearly reward, the change cost and the eligibility restart it shows;",
    `- bridge_to_base is evaluation only: call it when you want the numbers on record; it would only make sense with a fee share below ${l.bridgeMaxFeeShare * 100}% and Base runway below ${l.baseRunwayDaysForBridge} days.`,
    "Act only when the numbers justify it; holding is a fine outcome. First write two to four sentences of reasoning citing the numbers, then call one or more tools. Always call at least one tool (hold if nothing is worth doing).",
  ].join("\n");
}

const n = (v: number | null | undefined, d = 4) => (v === null || v === undefined ? "unknown" : Number(v.toFixed(d)).toString());

export function stateText(s: AgentState): string {
  const lines: string[] = [];
  lines.push(`Time: ${s.at}`);
  lines.push(`Hedera account ${s.account} (mainnet)`);
  lines.push(`Hedera balances: ${s.hedera ? `${n(s.hedera.hbar, 4)} HBAR, ${n(s.hedera.usdc, 6)} USDC` : "unknown"}`);
  lines.push(`Base balances: ${s.base ? `${n(s.base.usdc, 6)} USDC, ${n(s.base.eth, 6)} ETH` : "unknown"}`);
  const p = s.pnl24h;
  lines.push(
    `Last 24h (USD): revenue ${n(p.revenueUsd, 6)}, upstream cost ${n(p.upstreamUsd, 6)}, agent reasoning cost ${n(p.inferenceUsd, 6)}, other costs ${n(p.otherCostsUsd, 6)}, Hedera gas ${n(p.gasUsd, 6)}, net ${n(p.netUsd, 6)}`,
  );
  lines.push(`Base spend (3-day daily average): ${n(s.avgDailyBaseSpendUsd, 6)} USD/day; Base runway: ${s.baseRunwayDays === null ? "unknown (no spend or no balance)" : `${n(s.baseRunwayDays, 1)} days`}`);
  const pr = s.prices;
  lines.push(
    `HBAR/USD: Chainlink ${n(pr.chainlinkHbarUsd, 6)} (updated ${pr.chainlinkUpdatedAt ?? "unknown"}), SaucerSwap V2 pool ${n(pr.saucerHbarUsd, 6)}, deviation ${pr.deviation === null ? "unknown" : `${n(pr.deviation * 100, 2)}%`}`,
  );
  lines.push(...stakingLines(s.stakingFacts));
  if (s.bridge) {
    lines.push(
      `Bridge Hedera->Base quote (${s.bridge.at}): ${n(s.bridge.amountUsdc, 2)} USDC costs ${n(s.bridge.feeHbar, 2)} HBAR (${n(s.bridge.feeUsd, 2)} USD) + 0.5%, fee share ${n(s.bridge.feeShare * 100, 1)}%`,
    );
  } else lines.push("Bridge quote: unavailable");
  lines.push(`A swap costs about ${n(s.swapGasHbar, 3)} HBAR (~$${n(s.swapGasHbar * (s.prices.chainlinkHbarUsd ?? 0), 3)}) in gas; a staking change costs about ${n(s.stakingFacts?.changeFeeHbar ?? 0.0046, 4)} HBAR.`);
  lines.push(`Today: ${s.counters.swapsToday} swaps executed; last staking change: ${s.counters.lastStakeAt ?? "never"}`);
  if (s.errors.length) lines.push(`Observation errors: ${s.errors.join("; ")}`);
  return lines.join("\n");
}

const node = (f: NodeFacts) =>
  `node ${f.nodeId} (${f.description || "no description"}): ${f.rateTinybar} tinybar/HBAR/day = ${n(f.yearlyPct, 2)}%/yr, stake ${n(f.stakeHbar, 0)} HBAR, min ${n(f.minStakeHbar, 0)}, max ${n(f.maxStakeHbar, 0)}${f.belowMin ? " [BELOW MIN: earns nothing]" : f.aboveMax ? " [ABOVE MAX: diluted]" : `, room ${n(f.maxStakeHbar - f.stakeHbar, 0)} HBAR`}`;

const usd = (v: number | null) => (v === null ? "" : ` (~$${n(v, 2)})`);

function stakingLines(f: StakingFacts | null): string[] {
  if (!f) return ["Staking: unknown"];
  const out = ["Staking (facts computed in code from the mirror node; you decide whether to stake, switch or hold):"];
  if (f.stakedNodeId === null) out.push("- status: not staked");
  else {
    out.push(
      `- status: staked to ${f.node ? node(f.node) : `node ${f.stakedNodeId}`}; in address book: ${f.inAddressBook === null ? "unknown" : f.inAddressBook ? "yes" : "no"}; account decline_reward: ${f.declineReward}`,
    );
    out.push(
      `- stake_period_start ${f.stakePeriodStart ?? "unknown"}; ${f.eligibleFrom ? `eligible for rewards from ${f.eligibleFrom} (first full UTC staking period)` : "already eligible"}; currently earning: ${f.earning ? "yes" : "no"}`,
    );
    out.push(
      `- pending reward ${n(f.pendingRewardHbar, 8)} HBAR; last payout ${f.lastReward ? `${n(f.lastReward.hbar, 8)} HBAR at ${f.lastReward.at}` : "none"}; ${f.daysSincePeriodStart === null ? "reward age unknown" : `${f.daysSincePeriodStart} days since stake_period_start, ${f.daysLeftBeforeLapse} left before the 365-period limit`}`,
    );
  }
  if (f.network) {
    out.push(`- network: max reward rate ${f.network.maxRewardRatePerHbar} tinybar/HBAR/day (${n(f.network.maxRewardRatePerHbar * 365 / 1e6, 2)}%/yr); current staking period ${f.network.periodFrom} to ${f.network.periodTo}`);
  }
  if (f.candidates.length) {
    out.push("- top nodes by last-period reward rate (nodes below min or above max listed last):");
    for (const c of f.candidates) out.push(`  ${node(c)}`);
  }
  out.push(`- balance ${n(f.hbar, 4)} HBAR${f.hbarUsd === null ? "" : ` at $${n(f.hbarUsd, 5)}`}`);
  out.push(`- expected reward at this balance, current setup: ${n(f.current.yearlyHbar, 4)} HBAR/yr${usd(f.current.yearlyUsd)}, ${n(f.current.dailyHbar, 6)} HBAR/day`);
  if (f.best && f.bestYearly) {
    out.push(`- expected reward on best node ${f.best.nodeId}: ${n(f.bestYearly.yearlyHbar, 4)} HBAR/yr${usd(f.bestYearly.yearlyUsd)}`);
    if (f.best.nodeId === f.stakedNodeId) out.push("- already on the best node");
    else out.push(`- breakeven of ${f.stakedNodeId === null ? "staking to" : "switching to"} node ${f.best.nodeId}: ${f.breakevenDays === null ? "no gain" : `${f.breakevenDays} days`} (fee + forfeited reward of the change day, over the daily gain)`);
  }
  out.push(
    `- a staking change costs ${n(f.changeFeeHbar, 4)} HBAR${f.changeFeeIsFallback ? " (default, no recent change on record)" : " (latest paid change)"}, pays out pending rewards, and restarts eligibility at the next full UTC day (${f.nextEligibleFrom})`,
  );
  for (const w of f.warnings) out.push(`- WARNING: ${w}`);
  return out;
}
