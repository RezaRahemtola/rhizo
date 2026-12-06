import { createHash, randomUUID } from "node:crypto";
import { freemem, totalmem } from "node:os";
import type { Env } from "../config.js";
import type { Db } from "../db/index.js";
import { insertDecision, lastCycleStart, updateDecisionOutcome } from "../db/decisions.js";
import { CREDITS_PER_USD } from "../compute/aleph.js";
import { BRIDGE_PCT_FEE } from "../treasury/bridge.js";
import { toolsFor, type Action, type ToolDef } from "./actions.js";
import { checkAction, DEFAULT_LIMITS, type GuardResult, type Limits } from "./guards.js";
import type { AgentDecision, ChatTurn, DecideInput, Escalation } from "./llm.js";
import { stateText, systemPrompt } from "./prompt.js";
import type { AgentState } from "./state.js";
import type { Executor } from "./tools.js";
import { log as logger } from "../log.js";

export type LoopDeps = {
  db: Db;
  env: Env;
  observe: () => Promise<AgentState>;
  decide: (input: DecideInput) => Promise<AgentDecision>;
  /** Publishes the decision row to the HCS decisions topic; resolves to its sequence number. */
  publish: (decisionId: number) => Promise<number>;
  execute: Executor;
  /** Records and publishes decisions but never executes them. */
  dryRun: boolean;
  limits?: Limits;
  /** TEE beta agent on mainnet: its own prompt and state text, staking and compute credits only. */
  tee?: boolean;
  /** toolsFor(env) when absent. */
  tools?: ToolDef[];
  /** Model turns per cycle; DEFAULT_MAX_STEPS when absent. */
  maxSteps?: number;
  /** Wait before re-observing after an executed action, so the mirror node has the new balances. */
  settleMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  log?: (line: string) => void;
};

export const DEFAULT_MAX_STEPS = 3;
const DEFAULT_SETTLE_MS = 8000;

export type CycleDecision = { id: number; step: number; action: Action; guard: GuardResult; outcome: string; hcsSeq?: number };
export type CycleStep = {
  step: number;
  /** State text this step decided on. */
  stateText: string;
  digest: string;
  reasoning: string;
  model?: string;
  escalation?: Escalation;
  decisions: CycleDecision[];
};
export type CycleReport = {
  cycleId: string;
  /** Latest observed (or, in dry run, estimated) state. */
  state: AgentState | null;
  /** First step's state text and digest. */
  stateText: string;
  digest: string;
  reasoning: string;
  /** Model whose actions the first step used; absent when no model answered. */
  model?: string;
  escalation?: Escalation;
  decisions: CycleDecision[];
  steps: CycleStep[];
};

const errMsg = (e: unknown) => (e instanceof Error ? e.message.split("\n")[0]! : String(e)).slice(0, 300);
const sha256 = (t: string) => createHash("sha256").update(t).digest("hex");

function paramsOf(a: Action, dryRun: boolean): string {
  const { type: _t, ...rest } = a;
  return JSON.stringify(dryRun ? { ...rest, dry_run: true } : rest);
}

// Keeps later actions of the same cycle guarded against what earlier ones did (or would have done).
function applyToState(s: AgentState, a: Action, now: number): void {
  if (a.type === "stake_hbar") {
    s.counters.lastStakeAt = new Date(now).toISOString();
    if (s.staking) s.staking.stakedNodeId = a.nodeId;
  } else if (a.type === "swap_hbar_to_usdc" || a.type === "swap_usdc_to_hbar") {
    s.counters.swapsToday++;
    const px = s.prices.chainlinkHbarUsd ?? 0;
    if (s.hedera) s.hedera.hbar -= s.fees[a.type].hbar;
    if (s.hedera && a.type === "swap_hbar_to_usdc") {
      s.hedera.hbar -= a.hbar;
      s.hedera.usdc += a.hbar * px;
    } else if (s.hedera && a.type === "swap_usdc_to_hbar") {
      s.hedera.usdc -= a.usdc;
      if (px > 0) s.hedera.hbar += a.usdc / px;
    }
  } else if (a.type === "bridge_to_base") {
    s.counters.bridgesToday++;
    if (s.hedera) {
      s.hedera.usdc -= a.usdc;
      s.hedera.hbar -= (s.bridge?.feeHbar ?? 0) + s.fees.bridge_to_base.hbar;
    }
    s.bridgeInFlightUsdc += a.usdc * (1 - BRIDGE_PCT_FEE);
    if (s.base?.usdc != null && s.avgDailyBaseSpendUsd > 0) {
      s.baseRunwayDays = Math.round(((s.base.usdc + s.bridgeInFlightUsdc) / s.avgDailyBaseSpendUsd) * 10) / 10;
    }
  } else if (a.type === "aave_supply" || a.type === "aave_withdraw") {
    const sign = a.type === "aave_supply" ? -1 : 1;
    if (a.type === "aave_supply") s.counters.lastAaveSupplyAt = new Date(now).toISOString();
    else s.counters.lastAaveWithdrawAt = new Date(now).toISOString();
    if (s.base?.usdc != null) s.base.usdc += sign * a.usd;
    if (s.aave) s.aave.valueUsd -= sign * a.usd;
  } else if (a.type === "swap_usdc_to_eth") {
    s.counters.lastEthSwapAt = new Date(now).toISOString();
    if (s.base?.usdc != null) s.base.usdc -= a.usd;
    if (s.base?.eth != null && s.ethUsd) s.base.eth += a.usd / s.ethUsd;
  } else if (a.type === "saucerswap_add_liquidity") {
    if (s.hedera) {
      s.hedera.usdc -= a.usd;
      s.hedera.hbar -= s.fees.lp_add.hbar + (s.lp?.pairHbarUsd ? a.usd / s.lp.pairHbarUsd : 0);
    }
  } else if (a.type === "saucerswap_remove_liquidity") {
    if (s.hedera) s.hedera.hbar -= s.fees.lp_remove.hbar;
    if (s.lp) s.lp.lpAtomic = (BigInt(s.lp.lpAtomic) - (BigInt(s.lp.lpAtomic) * BigInt(Math.round(a.share * 1e6))) / 1_000_000n).toString();
  } else if (a.type === "buy_compute_credits") {
    s.counters.creditBuysToday++;
    if (s.base?.usdc != null) s.base.usdc -= a.usd;
    if (s.compute) {
      s.compute.credits += a.usd * CREDITS_PER_USD;
      if (s.compute.costPerHour > 0) s.compute.runwayDays = s.compute.credits / (s.compute.costPerHour * 24);
    }
  }
}

function turnSummary(reasoning: string, actions: Action[]): string {
  return [reasoning.trim(), `Called: ${actions.map((a) => `${a.type} ${paramsOf(a, false)}`).join("; ")}`].filter(Boolean).join("\n");
}

function resultsText(step: number, decisions: CycleDecision[]): string {
  return [`Results of step ${step}:`, ...decisions.map((d) => `- ${d.action.type} ${paramsOf(d.action, false)}: ${d.guard.ok ? "guard ok" : `guard rejected: ${d.guard.reason}`}; ${d.outcome}`)].join("\n");
}

const stepLine = (step: number, max: number) =>
  `Step ${step} of ${max}${step === max ? " (last: actions you call now run, then the cycle ends)" : ""}. Call more tools, or hold to end the cycle.`;

/**
 * Up to `maxSteps` model turns. Each turn: decide -> per action: guard, record, publish to HCS, then execute. The next
 * turn sees the results and a fresh observation (in dry run, the previous state with the actions applied). A turn with
 * a hold, a failed observation or a failed decide ends the cycle. An action whose decision could not be published is
 * never executed. Never throws.
 */
export async function runCycle(deps: LoopDeps): Promise<CycleReport> {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((l: string) => logger.info(`[agent] ${l}`));
  const limits = deps.limits ?? DEFAULT_LIMITS;
  const maxSteps = Math.max(1, Math.floor(deps.maxSteps ?? DEFAULT_MAX_STEPS));
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const cycleId = randomUUID();

  let state: AgentState | null = null;
  let text: string;
  try {
    state = await deps.observe();
    text = stateText(state, limits, deps.tee);
  } catch (e) {
    text = `observation failed: ${errMsg(e)}`;
  }

  const steps: CycleStep[] = [];
  const history: ChatTurn[] = [];
  let prompt = maxSteps > 1 ? `${text}\n\n${stepLine(1, maxSteps)}` : text;
  for (let step = 1; step <= maxSteps; step++) {
    const digest = sha256(text);
    let actions: Action[];
    let reasoning = "";
    let model: string | undefined;
    let escalation: Escalation | undefined;
    if (!state) {
      actions = [{ type: "hold", reason: text }];
    } else {
      try {
        const r = await deps.decide({ system: systemPrompt(limits, maxSteps, deps.tee ? "tee" : deps.env), state: prompt, tools: deps.tools ?? toolsFor(deps.tee ? "tee" : deps.env), history: [...history] });
        actions = r.actions.length > 0 ? r.actions : [{ type: "hold", reason: "no action returned" }];
        reasoning = r.reasoning;
        model = r.model;
        escalation = r.escalation;
      } catch (e) {
        actions = [{ type: "hold", reason: `decide failed: ${errMsg(e)}` }];
      }
    }

    const decisions: CycleDecision[] = [];
    let executed = false;
    for (const action of actions) {
      const guard: GuardResult = state ? checkAction(action, state, limits, now()) : { ok: true };
      const guardResult = guard.ok ? "ok" : `rejected: ${guard.reason}`;
      const why = [reasoning.trim(), action.type === "hold" || !action.reason ? undefined : `Action: ${action.reason}`].filter(Boolean).join("\n") || action.reason;
      const id = insertDecision(deps.db, {
        cycleId,
        step,
        env: deps.env,
        action: action.type,
        params: paramsOf(action, deps.dryRun),
        reasoning: why,
        inputsDigest: digest,
        guardResult,
        model,
        escalation: escalation?.reason,
        firstModel: escalation?.firstModel,
        firstReasoning: escalation?.firstReasoning,
        dry: deps.dryRun,
      });

      let hcsSeq: number | undefined;
      let outcome: string | undefined;
      try {
        hcsSeq = await deps.publish(id);
      } catch (e) {
        outcome = `not executed: publish failed: ${errMsg(e)}`;
      }
      if (hcsSeq === undefined) {
        outcome = action.type === "hold" ? "held (publish failed)" : (outcome ?? "not executed: not published");
      } else if (!guard.ok) {
        outcome = "rejected by guard";
      } else if (action.type === "hold") {
        outcome = "held";
      } else if (deps.dryRun) {
        outcome = "dry run: not executed";
        if (state) applyToState(state, action, now());
      } else {
        try {
          outcome = `executed: ${await deps.execute(action, { decisionId: id })}`;
          executed = true;
          if (state) applyToState(state, action, now());
        } catch (e) {
          outcome = `failed: ${errMsg(e)}`;
          // The payment may have settled before the failure: the buy still counts against the daily cap.
          if (state && action.type === "buy_compute_credits") state.counters.creditBuysToday++;
        }
      }
      updateDecisionOutcome(deps.db, id, outcome!, guardResult);
      log(`cycle ${cycleId.slice(0, 8)} step ${step} decision ${id} ${action.type} ${guardResult} -> ${outcome!}`);
      decisions.push({ id, step, action, guard, outcome: outcome!, hcsSeq });
    }
    steps.push({ step, stateText: text, digest, reasoning, model, escalation, decisions });

    if (!state || step === maxSteps || actions.some((a) => a.type === "hold")) break;

    history.push({ role: "user", content: prompt }, { role: "assistant", content: turnSummary(reasoning, actions) });
    let note = "";
    if (!deps.dryRun) {
      if (executed) await sleep(deps.settleMs ?? DEFAULT_SETTLE_MS);
      try {
        state = await deps.observe();
      } catch (e) {
        note = `Re-observation failed (${errMsg(e)}): the state below is estimated from the previous one.\n`;
      }
    } else note = "Dry run: nothing was executed; the state below assumes the accepted actions ran.\n";
    text = stateText(state, limits, deps.tee);
    prompt = `${resultsText(step, decisions)}\n\n${note}Updated state:\n${text}\n\n${stepLine(step + 1, maxSteps)}`;
  }

  const first = steps[0]!;
  return {
    cycleId,
    state,
    stateText: first.stateText,
    digest: first.digest,
    reasoning: first.reasoning,
    model: first.model,
    escalation: first.escalation,
    decisions: steps.flatMap((s) => s.decisions),
    steps,
  };
}

/**
 * Schedules each cycle `intervalMs` after the start of the env's last recorded cycle (read from the decisions table
 * after every cycle, so restarts never shorten the cadence); runs right away when that time has passed or there is no
 * cycle yet. A cycle that records nothing still waits a full interval from its own start.
 */
export function startLoop(deps: LoopDeps, intervalMs: number): () => void {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((l: string) => logger.info(`[agent] ${l}`));
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const arm = (dueAt: number) => {
    timer = setTimeout(run, Math.max(0, dueAt - now()));
    timer.unref();
  };
  const run = async () => {
    if (stopped) return;
    const startedAt = now();
    try {
      await runCycle(deps);
    } catch (e) {
      logger.error(`[agent] cycle crashed: ${errMsg(e)}`);
    }
    // The enclave has no metrics endpoint: its memory headroom is only visible in these log lines.
    if (deps.tee) {
      const mib = (b: number) => Math.round(b / 2 ** 20);
      log(`${deps.env} memory: rss ${mib(process.memoryUsage.rss())} MiB, system free ${mib(freemem())} of ${mib(totalmem())} MiB`);
    }
    if (stopped) return;
    arm(Math.max(lastCycleStart(deps.db, deps.env) ?? 0, startedAt) + intervalMs);
  };

  const last = lastCycleStart(deps.db, deps.env);
  const dueAt = last === undefined ? now() : last + intervalMs;
  log(`${deps.env} next cycle at ${new Date(Math.max(dueAt, now())).toISOString()} (last ${last === undefined ? "none" : new Date(last).toISOString()})`);
  arm(dueAt);
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
