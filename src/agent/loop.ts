import { createHash, randomUUID } from "node:crypto";
import type { Db } from "../db/index.js";
import { insertDecision, updateDecisionOutcome } from "../db/decisions.js";
import { TOOL_DEFS, type Action, type ToolDef } from "./actions.js";
import { checkAction, DEFAULT_LIMITS, type GuardResult, type Limits } from "./guards.js";
import type { AgentDecision, Escalation } from "./llm.js";
import { stateText, systemPrompt } from "./prompt.js";
import type { AgentState } from "./state.js";
import type { Executor } from "./tools.js";

export type LoopDeps = {
  db: Db;
  observe: () => Promise<AgentState>;
  decide: (input: { system: string; state: string; tools: ToolDef[] }) => Promise<AgentDecision>;
  /** Publishes the decision row to the HCS decisions topic; resolves to its sequence number. */
  publish: (decisionId: number) => Promise<number>;
  execute: Executor;
  /** Records and publishes decisions but never executes them. */
  dryRun: boolean;
  limits?: Limits;
  tools?: ToolDef[];
  now?: () => number;
  log?: (line: string) => void;
};

export type CycleDecision = { id: number; action: Action; guard: GuardResult; outcome: string; hcsSeq?: number };
export type CycleReport = {
  cycleId: string;
  state: AgentState | null;
  stateText: string;
  digest: string;
  reasoning: string;
  /** Model whose actions were used; absent when no model answered. */
  model?: string;
  escalation?: Escalation;
  decisions: CycleDecision[];
};

const errMsg = (e: unknown) => (e instanceof Error ? e.message.split("\n")[0]! : String(e)).slice(0, 300);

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
    if (s.hedera && a.type === "swap_hbar_to_usdc") {
      s.hedera.hbar -= a.hbar;
      s.hedera.usdc += a.hbar * px;
    } else if (s.hedera && a.type === "swap_usdc_to_hbar") {
      s.hedera.usdc -= a.usdc;
      if (px > 0) s.hedera.hbar += a.usdc / px;
    }
  }
}

/**
 * observe -> state text -> decide -> per action: guard, record, publish to HCS, then execute.
 * An action whose decision could not be published is never executed. Never throws.
 */
export async function runCycle(deps: LoopDeps): Promise<CycleReport> {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((l: string) => console.log(`[agent] ${l}`));
  const limits = deps.limits ?? DEFAULT_LIMITS;
  const cycleId = randomUUID();

  let state: AgentState | null = null;
  let text: string;
  try {
    state = await deps.observe();
    text = stateText(state, limits);
  } catch (e) {
    text = `observation failed: ${errMsg(e)}`;
  }
  const digest = createHash("sha256").update(text).digest("hex");

  let actions: Action[];
  let reasoning = "";
  let model: string | undefined;
  let escalation: Escalation | undefined;
  if (!state) {
    actions = [{ type: "hold", reason: text }];
  } else {
    try {
      const r = await deps.decide({ system: systemPrompt(limits), state: text, tools: deps.tools ?? TOOL_DEFS });
      actions = r.actions.length > 0 ? r.actions : [{ type: "hold", reason: "no action returned" }];
      reasoning = r.reasoning;
      model = r.model;
      escalation = r.escalation;
    } catch (e) {
      actions = [{ type: "hold", reason: `decide failed: ${errMsg(e)}` }];
    }
  }

  const decisions: CycleDecision[] = [];
  for (const action of actions) {
    const guard: GuardResult = state ? checkAction(action, state, limits, now()) : { ok: true };
    const guardResult = guard.ok ? "ok" : `rejected: ${guard.reason}`;
    const why = [reasoning.trim(), action.type === "hold" || !action.reason ? undefined : `Action: ${action.reason}`].filter(Boolean).join("\n") || action.reason;
    const id = insertDecision(deps.db, {
      cycleId,
      env: "mainnet",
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
        if (state) applyToState(state, action, now());
      } catch (e) {
        outcome = `failed: ${errMsg(e)}`;
      }
    }
    updateDecisionOutcome(deps.db, id, outcome!, guardResult);
    log(`cycle ${cycleId.slice(0, 8)} decision ${id} ${action.type} ${guardResult} -> ${outcome!}`);
    decisions.push({ id, action, guard, outcome: outcome!, hcsSeq });
  }
  return { cycleId, state, stateText: text, digest, reasoning, model, escalation, decisions };
}

/** Runs a cycle now and every `intervalMs`; a cycle still running skips the next tick. */
export function startLoop(deps: LoopDeps, intervalMs: number): () => void {
  let running = false;
  const tick = () => {
    if (running) return;
    running = true;
    runCycle(deps)
      .catch((e) => console.error(`[agent] cycle crashed: ${errMsg(e)}`))
      .finally(() => {
        running = false;
      });
  };
  tick();
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
