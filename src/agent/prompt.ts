import type { Env } from "../config.js";
import type { NodeFacts, StakingFacts } from "../treasury/staking.js";
import { CREDITS_PER_USD } from "../compute/aleph.js";
import { allowanceText, allowedBridgeToBase, allowedCreditBuyUsd, allowedSwapHbarToUsdc, allowedSwapUsdcToHbar, DEFAULT_LIMITS, type Limits } from "./guards.js";
import type { AgentState } from "./state.js";

function testnetSystemPrompt(maxSteps: number): string {
  return [
    "You are Rhizo, an autonomous AI agent that sells AI inference on Hedera. This is your Hedera testnet account: testnet HBAR has no market value.",
    "Your only job here is native HBAR staking. Every action is published with your reasoning to a public Hedera Consensus Service topic before it runs.",
    "Goal: earn the best staking reward rate on the account's HBAR while avoiding needless staking changes.",
    "Rules enforced in code (a call breaking them is rejected and logged):",
    "- staking: a listed node other than the current one, at most once per day; no lock-up, it moves no HBAR. The Staking lines are computed facts.",
    "There are no swaps and no bridge on testnet: your tools are stake_hbar and hold.",
    ...(maxSteps > 1 ? [`A cycle has up to ${maxSteps} steps: after your tools run you see their results and the updated state. Call hold when done.`] : []),
    "Write two to four sentences of reasoning citing the numbers, then call at least one tool. Holding is a fine outcome.",
  ].join("\n");
}

function teeSystemPrompt(l: Limits, maxSteps: number): string {
  return [
    "You are Rhizo, an autonomous AI agent running inside an AMD SEV-SNP enclave on Aleph Cloud, with a Hedera mainnet account. Your key was born in the enclave and is lost if the VM stops.",
    "Every action is published with your reasoning to a public Hedera Consensus Service topic before it runs.",
    "Goals, in order: keep the VM paid with compute credits; earn staking yield on your HBAR; avoid needless fees.",
    "Rules enforced in code (a call breaking them is rejected and logged):",
    "- staking: a listed node other than the current one, at most once per day; no lock-up, it moves no HBAR. The Staking lines are computed facts;",
    `- buy_compute_credits: at most ${l.maxCreditBuyUsd} USD per buy and ${l.maxCreditBuysPerDay} per UTC day, only while compute runway is below ${l.creditRunwayDaysToBuy} days, and at least ${l.minBaseUsdcAfterBuy} USDC must stay on Base.`,
    "When the state says to buy credits, call buy_compute_credits with an amount up to the stated maximum; never above it.",
    "Staking: if the state shows you already staked to the best node, do not call stake_hbar.",
    "There are no swaps and no bridge: your tools are stake_hbar, buy_compute_credits and hold.",
    ...(maxSteps > 1 ? [`A cycle has up to ${maxSteps} steps: after your tools run you see their results and the updated state. Call hold when done.`] : []),
    "Write two to four sentences of reasoning citing the numbers, then call at least one tool. Holding is a fine outcome.",
  ].join("\n");
}

export function systemPrompt(l: Limits, maxSteps = 1, env: Env | "tee" = "mainnet"): string {
  if (env === "tee") return teeSystemPrompt(l, maxSteps);
  if (env === "testnet") return testnetSystemPrompt(maxSteps);
  return [
    "You are Rhizo, an autonomous AI agent that sells AI inference for USDC and HBAR on Hedera and pays its upstream providers in USDC on Base.",
    "You manage your own treasury. Every action is published with your reasoning to a public Hedera Consensus Service topic before it runs.",
    "Goals, in order: keep HBAR for gas, HCS messages and refunds; keep Base funded so customers can be served; earn staking yield on idle HBAR; avoid needless trades and fees.",
    "Rules enforced in code (a call breaking them is rejected and logged):",
    `- reserve: at least ${l.minHbarReserve} HBAR always stays on the account;`,
    `- swaps: at most ${l.maxSwapUsd} USD each and ${l.maxSwapsPerDay} per UTC day, SaucerSwap within ${l.maxPriceDeviation * 100}% of Chainlink, and the estimated fee of the swap must be at most ${l.maxSwapGasShare * 100}% of the swap value (small swaps are rejected);`,
    `- exception: while Hedera HBAR is below the ${l.minHbarReserve} HBAR reserve, swap_usdc_to_hbar is allowed whatever its fee share, as long as the HBAR received exceeds the fee and the price check passes;`,
    "- staking: a listed node other than the current one, at most once per day; no lock-up, it moves no HBAR. The Staking lines are computed facts;",
    `- bridge_to_base: a flat native fee (about 61 HBAR, quoted in the state, paid on top of the reserve) plus 0.5%, so it only pays for large amounts: fee share at most ${l.bridgeMaxFeeShare * 100}%, only when Base runway is below ${l.baseRunwayDaysForBridge} days, and at most ${l.maxBridgesPerDay} per UTC day; USDC bridged in the last 6 hours counts as already on Base.`,
    ...(maxSteps > 1
      ? [`A cycle has up to ${maxSteps} steps: after your tools run you see their results and the updated state and can act again (e.g. swap HBAR to USDC, then bridge it). Call hold when done.`]
      : []),
    "Only call a swap or bridge tool when the state says it is allowed now, with an amount inside the stated range; otherwise do not consider it.",
    "Write two to four sentences of reasoning citing the numbers, then call at least one tool. Holding is a fine outcome.",
  ].join("\n");
}

const n = (v: number | null | undefined, d = 4) => (v === null || v === undefined ? "unknown" : Number(v.toFixed(d)).toString());

function testnetStateText(s: AgentState): string {
  const p = s.pnl24h;
  const lines = [
    `Time: ${s.at}`,
    `Hedera account ${s.account} (${s.env})`,
    `Hedera balances: ${s.hedera ? `${n(s.hedera.hbar, 4)} HBAR, ${n(s.hedera.usdc, 6)} USDC` : "unknown"}`,
    `Last 24h (USD): revenue ${n(p.revenueUsd, 6)}, upstream cost ${n(p.upstreamUsd, 6)}, other costs ${n(p.otherCostsUsd, 6)}, Hedera gas ${n(p.gasUsd, 6)}, net ${n(p.netUsd, 6)}`,
    `HBAR/USD: ${n(s.prices.chainlinkHbarUsd, 6)} (Chainlink, mainnet feed)`,
    ...stakingLines(s.stakingFacts),
    `Est. fees: staking change ${n(s.stakingFacts?.changeFeeHbar ?? 0.0046, 4)} HBAR`,
    `Last staking change: ${s.counters.lastStakeAt ?? "never"}`,
  ];
  if (s.errors.length) lines.push(`Observation errors: ${s.errors.join("; ")}`);
  return lines.join("\n");
}

function computeLine(s: AgentState, l: Limits): string {
  const c = s.compute;
  if (!c) return "Compute (Aleph credits): unknown";
  const runway = c.runwayDays === null ? "unknown (no cost)" : `${n(c.runwayDays, 1)} days`;
  const base = `Compute (Aleph credits): balance $${n(c.credits / CREDITS_PER_USD, 2)}, cost $${n((c.costPerHour * 24) / CREDITS_PER_USD, 3)}/day, runway ${runway}`;
  const a = allowedCreditBuyUsd(s, l);
  if ("reason" in a) return `${base} — credit buy not allowed now: ${a.reason}`;
  return `${base} — below the ${l.creditRunwayDaysToBuy}-day threshold: buy credits now, up to $${a.maxUsd.toFixed(2)} (${a.basis})`;
}

function teeStateText(s: AgentState, l: Limits): string {
  const p = s.pnl24h;
  const lines = [
    `Time: ${s.at}`,
    `Hedera account ${s.account} (mainnet, in the TEE)`,
    `Hedera balances: ${s.hedera ? `${n(s.hedera.hbar, 4)} HBAR, ${n(s.hedera.usdc, 6)} USDC` : "unknown"}`,
    `Base balances: ${s.base ? `${n(s.base.usdc, 6)} USDC, ${n(s.base.eth, 6)} ETH` : "unknown"}`,
    computeLine(s, l),
    `Last 24h (USD): revenue ${n(p.revenueUsd, 6)}, upstream cost ${n(p.upstreamUsd, 6)}, agent reasoning cost ${n(p.inferenceUsd, 6)}, other costs ${n(p.otherCostsUsd, 6)}, Hedera gas ${n(p.gasUsd, 6)}, net ${n(p.netUsd, 6)}`,
    `HBAR/USD: ${n(s.prices.chainlinkHbarUsd, 6)} (Chainlink)`,
    ...stakingLines(s.stakingFacts),
    `Est. fees: staking change ${n(s.stakingFacts?.changeFeeHbar ?? 0.0046, 4)} HBAR`,
    `Today: ${s.counters.creditBuysToday} credit buys attempted; last staking change: ${s.counters.lastStakeAt ?? "never"}`,
  ];
  if (s.errors.length) lines.push(`Observation errors: ${s.errors.join("; ")}`);
  return lines.join("\n");
}

export function stateText(s: AgentState, l: Limits = DEFAULT_LIMITS, tee = false): string {
  if (tee) return teeStateText(s, l);
  if (s.env === "testnet") return testnetStateText(s);
  const lines: string[] = [];
  lines.push(`Time: ${s.at}`);
  lines.push(`Hedera account ${s.account} (mainnet)`);
  lines.push(`Hedera balances: ${s.hedera ? `${n(s.hedera.hbar, 4)} HBAR, ${n(s.hedera.usdc, 6)} USDC` : "unknown"}`);
  const inFlight = s.bridgeInFlightUsdc > 0 ? `; in flight to Base: ${n(s.bridgeInFlightUsdc, 2)} USDC` : "";
  lines.push(`Base balances: ${s.base ? `${n(s.base.usdc, 6)} USDC, ${n(s.base.eth, 6)} ETH` : "unknown"}${inFlight}`);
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
  lines.push(
    s.bridge
      ? `Bridge Hedera->Base native fee (quoted ${s.bridge.at}): ${n(s.bridge.feeHbar, 2)} HBAR, plus gas and 0.5% of the amount`
      : "Bridge quote: unavailable",
  );
  lines.push(`Swap HBAR->USDC: ${allowanceText(allowedSwapHbarToUsdc(s, l), "HBAR")}`);
  lines.push(`Swap USDC->HBAR: ${allowanceText(allowedSwapUsdcToHbar(s, l), "USDC")}`);
  lines.push(`Bridge to Base: ${allowanceText(allowedBridgeToBase(s, l), "USDC")}`);
  lines.push(costLine(s));
  lines.push(`Today: ${s.counters.swapsToday} swaps, ${s.counters.bridgesToday} bridges executed; last staking change: ${s.counters.lastStakeAt ?? "never"}`);
  if (s.errors.length) lines.push(`Observation errors: ${s.errors.join("; ")}`);
  return lines.join("\n");
}

/** One line of estimated Hedera fees per action, in HBAR and USD. */
export function costLine(s: AgentState): string {
  const px = s.prices.chainlinkHbarUsd ?? 0;
  const c = (h: number) => `${n(h, 3)} HBAR ($${n(h * px, 3)})`;
  return `Est. fees: swap HBAR->USDC ${c(s.fees.swap_hbar_to_usdc.hbar)}, swap USDC->HBAR ${c(s.fees.swap_usdc_to_hbar.hbar)} incl. approve, bridge ${c(s.fees.bridge_to_base.hbar)} + native fee; staking change ${n(s.stakingFacts?.changeFeeHbar ?? 0.0046, 4)} HBAR`;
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
