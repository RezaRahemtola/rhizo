import type { Db } from "./index.js";

/** Gas used by an executed mainnet contract call of an agent action. */
export function recordGasUsed(db: Db, action: string, gasUsed: number, txId?: string, ts = new Date().toISOString()): void {
  db.prepare(`INSERT INTO action_gas (ts, action, gas_used, tx_id) VALUES (?, ?, ?, ?)`).run(ts, action, Math.round(gasUsed), txId ?? null);
}

export function lastGasUsed(db: Db, action: string): number | null {
  const r = db.prepare(`SELECT gas_used AS g FROM action_gas WHERE action = ? ORDER BY id DESC LIMIT 1`).get(action) as { g: number } | undefined;
  return r?.g ?? null;
}
