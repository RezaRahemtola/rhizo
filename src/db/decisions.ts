import type { Env } from "../config.js";
import type { Db } from "./index.js";

export type DecisionInput = {
  cycleId: string;
  ts?: string;
  env: Env;
  action: string;
  /** JSON string. */
  params?: string;
  reasoning?: string;
  inputsDigest?: string;
  guardResult?: string;
  outcome?: string;
  /** Model whose actions the cycle used. */
  model?: string;
  /** Why the free first pass handed the cycle to the stronger model; absent when it did not. */
  escalation?: string;
  firstModel?: string;
  firstReasoning?: string;
  /** Made under AGENT_DRY_RUN: never executed. */
  dry?: boolean;
  /** 1-based model turn within the cycle. */
  step?: number;
};

export function insertDecision(db: Db, d: DecisionInput): number {
  const r = db
    .prepare(
      `INSERT INTO decisions (cycle_id, ts, env, action, params, reasoning, inputs_digest, guard_result, outcome, model, escalation, first_model, first_reasoning, dry, step)
       VALUES (@cycleId, @ts, @env, @action, @params, @reasoning, @inputsDigest, @guardResult, @outcome, @model, @escalation, @firstModel, @firstReasoning, @dry, @step)`,
    )
    .run({
      cycleId: d.cycleId,
      ts: d.ts ?? new Date().toISOString(),
      env: d.env,
      action: d.action,
      params: d.params ?? null,
      reasoning: d.reasoning ?? null,
      inputsDigest: d.inputsDigest ?? null,
      guardResult: d.guardResult ?? null,
      outcome: d.outcome ?? null,
      model: d.model ?? null,
      escalation: d.escalation ?? null,
      firstModel: d.firstModel ?? null,
      firstReasoning: d.firstReasoning ?? null,
      dry: d.dry ? 1 : 0,
      step: d.step ?? 1,
    });
  return Number(r.lastInsertRowid);
}

export function updateDecisionOutcome(db: Db, id: number, outcome: string, guardResult: string): void {
  db.prepare(`UPDATE decisions SET outcome = ?, guard_result = ? WHERE id = ?`).run(outcome, guardResult, id);
}

export type DecisionRow = {
  id: number;
  cycleId: string;
  ts: string;
  env: Env;
  action: string;
  /** JSON string. */
  params: string | null;
  reasoning: string | null;
  inputsDigest: string | null;
  guardResult: string | null;
  outcome: string | null;
  hcsTopic: string | null;
  hcsSeq: number | null;
  hcsError: string | null;
  model: string | null;
  escalation: string | null;
  firstModel: string | null;
  firstReasoning: string | null;
  dry: boolean;
  /** 1-based model turn within the cycle. */
  step: number;
};

export function toDecisionRow(r: any): DecisionRow {
  return {
    id: r.id,
    cycleId: r.cycle_id,
    ts: r.ts,
    env: r.env,
    action: r.action,
    params: r.params,
    reasoning: r.reasoning,
    inputsDigest: r.inputs_digest,
    guardResult: r.guard_result,
    outcome: r.outcome,
    hcsTopic: r.hcs_topic,
    hcsSeq: r.hcs_seq,
    hcsError: r.hcs_error ?? null,
    model: r.model ?? null,
    escalation: r.escalation ?? null,
    firstModel: r.first_model ?? null,
    firstReasoning: r.first_reasoning ?? null,
    dry: !!r.dry,
    step: r.step ?? 1,
  };
}

export function getDecision(db: Db, id: number): DecisionRow | undefined {
  const r = db.prepare(`SELECT * FROM decisions WHERE id = ?`).get(id);
  return r ? toDecisionRow(r) : undefined;
}

export function listDecisions(db: Db, env: Env, limit: number, offset = 0): DecisionRow[] {
  return db
    .prepare(`SELECT * FROM decisions WHERE env = ? ORDER BY ts DESC, id DESC LIMIT ? OFFSET ?`)
    .all(env, limit, offset)
    .map(toDecisionRow);
}

/** Epoch ms of the first decision of the env's newest cycle; undefined when there is none. */
export function lastCycleStart(db: Db, env: Env): number | undefined {
  const cycle = db.prepare(`SELECT cycle_id FROM decisions WHERE env = ? ORDER BY ts DESC, id DESC LIMIT 1`).get(env) as { cycle_id: string } | undefined;
  if (!cycle) return undefined;
  const r = db.prepare(`SELECT MIN(ts) AS ts FROM decisions WHERE env = ? AND cycle_id = ?`).get(env, cycle.cycle_id) as { ts: string };
  const ms = Date.parse(r.ts);
  return Number.isNaN(ms) ? undefined : ms;
}

export type ExecutedStake = { node: number; decisionId: number; hcsTopic: string | null; hcsSeq: number | null };

/** Executed stake_hbar decisions by transaction id (SDK form 0.0.x@s.n). */
export function executedStakes(db: Db, env: Env): Map<string, ExecutedStake> {
  const out = new Map<string, ExecutedStake>();
  const rows = db
    .prepare(`SELECT id, outcome, hcs_topic, hcs_seq FROM decisions WHERE env = ? AND action = 'stake_hbar' AND dry = 0 AND outcome LIKE 'executed: staked to node %'`)
    .all(env) as { id: number; outcome: string; hcs_topic: string | null; hcs_seq: number | null }[];
  for (const r of rows) {
    const m = /staked to node (\d+), tx (\S+)$/.exec(r.outcome);
    if (m) out.set(m[2]!, { node: Number(m[1]), decisionId: r.id, hcsTopic: r.hcs_topic, hcsSeq: r.hcs_seq });
  }
  return out;
}

/** Transaction ids (SDK form 0.0.x@s.n) of executed stake_hbar decisions, mapped to the node staked to. */
export function executedStakeTxs(db: Db, env: Env): Map<string, number> {
  return new Map([...executedStakes(db, env)].map(([tx, s]) => [tx, s.node]));
}
