import { BRIDGE_PCT_FEE } from "../treasury/bridge.js";
import type { NodeFacts, StakingFacts } from "../treasury/staking.js";
import { DEFAULT_LIMITS, type Limits } from "./guards.js";
import type { AgentState } from "./state.js";

export function systemPrompt(l: Limits, maxSteps = 1): string {
  return [
    "You are Rhizo, an autonomous AI agent that sells AI inference for USDC and HBAR on Hedera and pays its upstream providers in USDC on Base.",
    "You manage your own treasury. Every action is published with your reasoning to a public Hedera Consensus Service topic before it runs.",
    "Goals, in order: keep HBAR for gas, HCS messages and refunds; keep Base funded so customers can be served; earn staking yield on idle HBAR; avoid needless trades and fees.",
    "Rules enforced in code (a call breaking them is rejected and logged):",
    `- reserve: at least ${l.minHbarReserve} HBAR always stays on the account;`,
    `- swaps: at most ${l.maxSwapUsd} USD each and ${l.maxSwapsPerDay} per UTC day, SaucerSwap within ${l.maxPriceDeviation * 100}% of Chainlink, and the gas of the swap must be at most ${l.maxSwapGasShare * 100}% of the swap value (small swaps are rejected);`,
    "- staking: a listed node other than the current one, at most once per day; no lock-up, it moves no HBAR. The Staking lines are computed facts;",
    `- bridge_to_base: a flat native fee (about 61 HBAR, quoted in the state, paid on top of the reserve) plus 0.5%, so it only pays for large amounts: fee share at most ${l.bridgeMaxFeeShare * 100}% and only when Base runway is below ${l.baseRunwayDaysForBridge} days.`,
    ...(maxSteps > 1
      ? [`A cycle has up to ${maxSteps} steps: after your tools run you see their results and the updated state and can act again (e.g. swap HBAR to USDC, then bridge it). Call hold when done.`]
      : []),
    "Write two to four sentences of reasoning citing the numbers, then call at least one tool. Holding is a fine outcome.",
  ].join("\n");
}

const n = (v: number | null | undefined, d = 4) => (v === null || v === undefined ? "unknown" : Number(v.toFixed(d)).toString());

export function stateText(s: AgentState, l: Limits = DEFAULT_LIMITS): string {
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
  lines.push(`HBAR/USD: ${n(pr.chainlinkHbarUsd, 6)} (Chainlink)`);
  if (pr.deviation === null) lines.push("WARNING: SaucerSwap pool price unknown: swaps are blocked");
  else if (pr.deviation > l.maxPriceDeviation) {
    lines.push(`WARNING: SaucerSwap pool deviates ${n(pr.deviation * 100, 2)}% from Chainlink: swaps are blocked`);
  }
  lines.push(...stakingLines(s.stakingFacts));
  if (s.bridge) {
    lines.push(
      `Bridge Hedera->Base quote (${s.bridge.at}): ${n(s.bridge.amountUsdc, 2)} USDC costs ${n(s.bridge.feeHbar, 2)} HBAR (${n(s.bridge.feeUsd, 2)} USD) + 0.5%, fee share ${n(s.bridge.feeShare * 100, 1)}%${
        l.bridgeMaxFeeShare > BRIDGE_PCT_FEE ? `; ${l.bridgeMaxFeeShare * 100}% needs at least ${n(s.bridge.feeUsd / (l.bridgeMaxFeeShare - BRIDGE_PCT_FEE), 0)} USDC` : ""
      }`,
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
    const out: string[] = [];
  if (f.stakedNodeId === null) out.push(`Staking: not staked (expected ${n(f.current.yearlyHbar, 4)} HBAR/yr)`);
  else {
    const rate = f.node ? `, ${n(f.node.yearlyPct, 2)}%/yr` : "";
    const earning = f.earning ? "earning" : f.eligibleFrom ? `not earning yet (eligible from ${f.eligibleFrom})` : "not earning";
    const pending = f.pendingRewardHbar > 0 ? `, pending ${n(f.pendingRewardHbar, 6)} HBAR` : "";
    out.push(`Staking: node ${f.stakedNodeId}${rate}, ${earning}${pending}, ~${n(f.current.yearlyHbar, 4)} HBAR/yr`);
  }
  if (f.best && f.bestYearly && f.best.nodeId !== f.stakedNodeId) {
    const gain = f.breakevenDays === null ? "no gain" : `breakeven ${f.breakevenDays} days`;
    out.push(`Best node ${f.best.nodeId}: ${n(f.best.yearlyPct, 2)}%/yr, ~${n(f.bestYearly.yearlyHbar, 4)} HBAR/yr, ${gain}; a change costs ${n(f.changeFeeHbar, 4)} HBAR and restarts eligibility at the next UTC day`);
  } else if (f.best) out.push("Already on the best node.");
  for (const w of f.warnings) if (!w.startsWith("not yet eligible") && !w.startsWith("account is not staked")) out.push(`WARNING: ${w}`);
  return out;
}
