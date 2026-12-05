import type { Env } from "../config.js";
import { AAVE_POOL } from "../base/aave.js";
import type { Db } from "./index.js";

const DAY_MS = 86_400_000;

const sumWhere = (db: Db, col: string, where: string, ...args: unknown[]): number =>
  (db.prepare(`SELECT COALESCE(SUM(${col}), 0) AS v FROM ledger_entries WHERE ${where}`).get(...args) as { v: number }).v;

/** Ends the note of an Aave withdraw transfer booked while no principal was on the books; aavePrincipalUsd skips those rows. */
export const AAVE_UNKNOWN_PRINCIPAL = "(unknown principal)";

/** Net USDC supplied to Aave: supplies are negative transfers, withdrawn principal positive; unknown-principal withdraws excluded. */
export function aavePrincipalUsd(db: Db, env: Env): number {
  return -sumWhere(
    db,
    "CAST(amount AS REAL)",
    `env = ? AND kind = 'transfer' AND counterparty = ? AND (note IS NULL OR note NOT LIKE '%' || ?)`,
    env,
    AAVE_POOL,
    AAVE_UNKNOWN_PRINCIPAL,
  );
}

export function aaveYieldUsd(db: Db, env: Env): number {
  return sumWhere(db, "usd_value", `env = ? AND kind = 'yield' AND counterparty = ?`, env, AAVE_POOL);
}

/** Net USD put into an LP pair; `pair` is the counterparty recorded on its transfer rows. */
export function lpBasisUsd(db: Db, env: Env, pair: string): number {
  return -sumWhere(db, "usd_value", `env = ? AND kind = 'transfer' AND counterparty = ?`, env, pair);
}

/** Base USDC outflow per day over the last `days`: upstream costs of sales, upstream, reasoning and compute rows. */
export function baseOutflowPerDayUsd(db: Db, env: Env, nowMs: number, days = 7): number {
  const since = new Date(nowMs - days * DAY_MS).toISOString();
  const costs = sumWhere(
    db,
    "ABS(usd_value)",
    `env = ? AND ts >= ? AND kind IN ('upstream_cost','agent_inference_cost','compute_cost')`,
    env,
    since,
  );
  const sales = sumWhere(db, "CAST(upstream_cost AS REAL)", `env = ? AND ts >= ? AND kind IN ('sale','owner_sale')`, env, since);
  return (costs + sales) / days;
}

/** Latest executed or failed attempt: a failed Base tx may still have landed. */
export function lastDefiAt(db: Db, env: Env, action: "aave_supply" | "aave_withdraw" | "swap_usdc_to_eth"): string | null {
  const r = db
    .prepare(
      `SELECT MAX(ts) AS ts FROM decisions WHERE env = ? AND action = ? AND (outcome LIKE 'executed%' OR outcome LIKE 'failed%')`,
    )
    .get(env, action) as { ts: string | null };
  return r.ts;
}

export function lastAutoEthTopUpAt(db: Db, env: Env): string | null {
  const r = db
    .prepare(`SELECT MAX(ts) AS ts FROM ledger_entries WHERE env = ? AND kind = 'swap' AND chain = 'base' AND note LIKE 'auto top-up%'`)
    .get(env) as { ts: string | null };
  return r.ts;
}
