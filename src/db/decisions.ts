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
