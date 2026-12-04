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
};

export function insertDecision(db: Db, d: DecisionInput): number {
  const r = db
    .prepare(
      `INSERT INTO decisions (cycle_id, ts, env, action, params, reasoning, inputs_digest, guard_result, outcome)
       VALUES (@cycleId, @ts, @env, @action, @params, @reasoning, @inputsDigest, @guardResult, @outcome)`,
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
