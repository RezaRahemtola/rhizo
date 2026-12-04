import { bestNode } from "../treasury/mirror.js";
import type { Limits } from "./guards.js";
import type { AgentState } from "./state.js";

export function systemPrompt(l: Limits): string {
  return [
    "You are Rhizo, an autonomous AI agent that sells AI inference for USDC and HBAR on Hedera and pays its own upstream providers in USDC on Base.",
    "You manage your own treasury. Every decision you make is published to a public Hedera Consensus Service topic before it runs, with your reasoning.",
    "Goals, in order: never run out of HBAR for gas, HCS messages and refunds; keep Base funded so customers can be served; earn yield on idle HBAR through native staking; avoid needless trades and fees.",
    "Rules enforced in code (a call breaking them is rejected and logged):",
    `- swaps: at most ${l.maxSwapUsd} USD each, at most ${l.maxSwapsPerDay} per UTC day, only when SaucerSwap and Chainlink HBAR/USD differ by at most ${l.maxPriceDeviation * 100}%, at least ${l.minHbarReserve} HBAR must stay on the account, and the estimated Hedera gas of the swap must be at most ${l.maxSwapGasShare * 100}% of the swap value (small swaps are rejected);`,
    "- staking: only to a node in the list, not the node already staked to, at most once per day. Staking has no lock-up, moves no HBAR and keeps it spendable, so the swap reserve does not apply to it;",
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
  if (s.staking) {
    lines.push(
      `Staking: ${s.staking.stakedNodeId === null ? "not staked" : `staked to node ${s.staking.stakedNodeId}`}, pending reward ${n(s.staking.pendingRewardHbar, 8)} HBAR${s.staking.declineReward ? ", declines rewards" : ""}${s.staking.stakePeriodStart ? `, staking since ${s.staking.stakePeriodStart}` : ""}`,
    );
  } else lines.push("Staking: unknown");
  const best = bestNode(s.nodes);
  if (best) {
    const top = [...s.nodes].sort((a, b) => b.rewardRateStart - a.rewardRateStart || a.stakeHbar - b.stakeHbar).slice(0, 5);
    lines.push(`Consensus nodes: ${s.nodes.length}; best by reward rate: ${top.map((x) => `node ${x.nodeId} (${x.rewardRateStart} tinybar/HBAR/day, ${x.description})`).join("; ")}`);
  }
  if (s.bridge) {
    lines.push(
      `Bridge Hedera->Base quote (${s.bridge.at}): ${n(s.bridge.amountUsdc, 2)} USDC costs ${n(s.bridge.feeHbar, 2)} HBAR (${n(s.bridge.feeUsd, 2)} USD) + 0.5%, fee share ${n(s.bridge.feeShare * 100, 1)}%`,
    );
  } else lines.push("Bridge quote: unavailable");
  lines.push(`A swap costs about ${n(s.swapGasHbar, 3)} HBAR (~$${n(s.swapGasHbar * (s.prices.chainlinkHbarUsd ?? 0), 3)}) in gas; a staking change costs a few thousandths of an HBAR.`);
  lines.push(`Today: ${s.counters.swapsToday} swaps executed; last staking change: ${s.counters.lastStakeAt ?? "never"}`);
  if (s.errors.length) lines.push(`Observation errors: ${s.errors.join("; ")}`);
  return lines.join("\n");
}
