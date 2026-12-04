import type { Env } from "../config.js";
import { toDecisionRow, type DecisionRow } from "./decisions.js";
import type { Db } from "./index.js";

export const REFUND_PENDING_NOTE = "refund_pending";

export type LedgerKind =
  | "revenue"
  | "refund"
  | "upstream_cost"
  | "agent_inference_cost"
  | "hedera_fee"
  | "trade_open"
  | "trade_close"
  | "trade_settlement"
  | "trading_fee"
  | "swap"
  | "bridge"
  | "transfer"
  | "owner_revenue"
  | "capital_in"
  | "capital_out";

export type LedgerEntryInput = {
  ts?: string;
  env: Env;
  kind: LedgerKind;
  chain: string;
  asset: string;
  /** Signed decimal string. */
  amount: string;
  usdValue: number;
  counterparty?: string;
  txId?: string;
  explorerUrl?: string;
  linkStatus?: "linked" | "pending";
  requestId?: string;
  decisionId?: number;
  note?: string;
};

export type LedgerRow = {
  id: number;
  ts: string;
  env: Env;
  kind: LedgerKind;
  chain: string;
  asset: string;
  amount: string;
  usdValue: number;
  counterparty: string | null;
  txId: string | null;
  explorerUrl: string | null;
  linkStatus: "linked" | "pending";
  requestId: string | null;
  decisionId: number | null;
  note: string | null;
  hcsTopic: string | null;
  hcsSeq: number | null;
};

export type Summary = {
  revenueUsd: number;
  costsUsd: number;
  tradingPnlUsd: number;
  ownerRevenueUsd: number;
  ownerRequests: number;
  capitalInUsd: number;
  capitalOutUsd: number;
  netUsd: number;
  uniquePayers: number;
  ownerPayers: number;
  paidRequests: number;
  hederaTxCount: number;
};

// Atomic USDC (6 decimals) to a fixed 6-decimal string.
export function formatUsdc(atomic: bigint): string {
  const neg = atomic < 0n;
  const abs = neg ? -atomic : atomic;
  const frac = (abs % 1_000_000n).toString().padStart(6, "0");
  return `${neg ? "-" : ""}${abs / 1_000_000n}.${frac}`;
}

export function insertEntry(db: Db, e: LedgerEntryInput): number {
  const r = db
    .prepare(
      `INSERT INTO ledger_entries
         (ts, env, kind, chain, asset, amount, usd_value, counterparty, tx_id, explorer_url, link_status, request_id, decision_id, note)
       VALUES (@ts, @env, @kind, @chain, @asset, @amount, @usdValue, @counterparty, @txId, @explorerUrl, @linkStatus, @requestId, @decisionId, @note)`,
    )
    .run({
      ts: e.ts ?? new Date().toISOString(),
      env: e.env,
      kind: e.kind,
      chain: e.chain,
      asset: e.asset,
      amount: e.amount,
      usdValue: e.usdValue,
      counterparty: e.counterparty ?? null,
      txId: e.txId ?? null,
      explorerUrl: e.explorerUrl ?? null,
      linkStatus: e.linkStatus ?? "linked",
      requestId: e.requestId ?? null,
      decisionId: e.decisionId ?? null,
      note: e.note ?? null,
    });
  return Number(r.lastInsertRowid);
}

export function updateEntry(
  db: Db,
  id: number,
  e: Pick<LedgerEntryInput, "amount" | "usdValue" | "txId" | "explorerUrl" | "linkStatus" | "note">,
): void {
  db.prepare(
    `UPDATE ledger_entries SET amount = ?, usd_value = ?, tx_id = ?, explorer_url = ?, link_status = ?, note = ? WHERE id = ?`,
  ).run(e.amount, e.usdValue, e.txId ?? null, e.explorerUrl ?? null, e.linkStatus ?? "linked", e.note ?? null, id);
}

export function deleteEntry(db: Db, id: number): void {
  db.prepare(`DELETE FROM ledger_entries WHERE id = ? AND hcs_seq IS NULL`).run(id);
}

/** Whether a customer payment with this transaction id is already in the ledger. */
export function hasRevenueTx(db: Db, txId: string): boolean {
  return (
    db.prepare(`SELECT 1 FROM ledger_entries WHERE tx_id = ? AND kind IN ('revenue', 'owner_revenue') LIMIT 1`).get(txId) !==
    undefined
  );
}

// Table names are interpolated into SQL: the union type is the only guard, never pass user input.
export function setHcsSeq(db: Db, table: "ledger_entries" | "decisions", id: number, topic: string, seq: number): void {
  db.prepare(`UPDATE ${table} SET hcs_topic = ?, hcs_seq = ? WHERE id = ?`).run(topic, seq, id);
}

export function setHcsError(db: Db, table: "ledger_entries" | "decisions", id: number, error: string): void {
  db.prepare(`UPDATE ${table} SET hcs_error = ? WHERE id = ?`).run(error, id);
}

// Rows marked with hcs_error are given up on and excluded. `envs` restricts the window to those envs.
export function unpublished(db: Db, table: "ledger_entries", limit: number, envs?: Env[]): LedgerRow[];
export function unpublished(db: Db, table: "decisions", limit: number, envs?: Env[]): DecisionRow[];
export function unpublished(db: Db, table: "ledger_entries" | "decisions", limit: number, envs?: Env[]) {
  if (envs && envs.length === 0) return [];
  const filter = envs ? ` AND env IN (${envs.map(() => "?").join(",")})` : "";
  // A reserved refund is rewritten once the request ends; it is published in its final form.
  const pendingRefund = table === "ledger_entries" ? ` AND NOT (kind = 'refund' AND COALESCE(note, '') LIKE '%${REFUND_PENDING_NOTE}%')` : "";
  const rows = db
    .prepare(`SELECT * FROM ${table} WHERE hcs_seq IS NULL AND hcs_error IS NULL${pendingRefund}${filter} ORDER BY id LIMIT ?`)
    .all(...(envs ?? []), limit) as Record<string, unknown>[];
  return table === "ledger_entries" ? rows.map(toLedgerRow) : rows.map(toDecisionRow);
}

function toLedgerRow(r: any): LedgerRow {
  return {
    id: r.id,
    ts: r.ts,
    env: r.env,
    kind: r.kind,
    chain: r.chain,
    asset: r.asset,
    amount: r.amount,
    usdValue: r.usd_value,
    counterparty: r.counterparty,
    txId: r.tx_id,
    explorerUrl: r.explorer_url,
    linkStatus: r.link_status,
    requestId: r.request_id,
    decisionId: r.decision_id,
    note: r.note,
    hcsTopic: r.hcs_topic,
    hcsSeq: r.hcs_seq,
  };
}

export function listEntries(db: Db, env: Env, limit: number, offset: number): LedgerRow[] {
  return db
    .prepare(`SELECT * FROM ledger_entries WHERE env = ? ORDER BY id DESC LIMIT ? OFFSET ?`)
    .all(env, limit, offset)
    .map(toLedgerRow);
}

const round6 = (n: number) => Math.round(n * 1e6) / 1e6;

// Cost kinds are recorded negative; abs() keeps the sum correct if a caller records them positive.
// Transfers, owner revenue and capital rows are excluded from revenue, costs, P&L and external counts;
// owner revenue and capital have their own fields.
export function summary(db: Db, env: Env): Summary {
  const sum = (where: string) =>
    (db.prepare(`SELECT COALESCE(SUM(usd_value), 0) AS v FROM ledger_entries WHERE env = ? AND ${where}`).get(env) as { v: number }).v;
  const sumAbs = (where: string) =>
    (db.prepare(`SELECT COALESCE(SUM(ABS(usd_value)), 0) AS v FROM ledger_entries WHERE env = ? AND ${where}`).get(env) as { v: number }).v;
  const count = (sql: string) => (db.prepare(sql).get(env) as { n: number }).n;

  // Refunds to owner payers carry the owner payment note and reduce owner revenue instead.
  const ownerNote = "note LIKE 'owner payment%'";
  const revenueUsd = round6(sum("kind = 'revenue'") - sumAbs(`kind = 'refund' AND (note IS NULL OR NOT ${ownerNote})`));
  const costsUsd = round6(
    sumAbs("kind IN ('upstream_cost','agent_inference_cost','hedera_fee','trading_fee','bridge','swap')"),
  );
  const tradingPnlUsd = round6(sum("kind IN ('trade_open','trade_close','trade_settlement')"));
  return {
    revenueUsd,
    costsUsd,
    tradingPnlUsd,
    ownerRevenueUsd: round6(sum("kind = 'owner_revenue'") - sumAbs(`kind = 'refund' AND ${ownerNote}`)),
    ownerRequests: count(`SELECT COUNT(*) AS n FROM ledger_entries WHERE env = ? AND kind = 'owner_revenue'`),
    capitalInUsd: round6(sumAbs("kind = 'capital_in'")),
    capitalOutUsd: round6(sumAbs("kind = 'capital_out'")),
    netUsd: round6(revenueUsd - costsUsd + tradingPnlUsd),
    uniquePayers: count(
      `SELECT COUNT(DISTINCT counterparty) AS n FROM ledger_entries WHERE env = ? AND kind = 'revenue' AND counterparty IS NOT NULL`,
    ),
    ownerPayers: count(
      `SELECT COUNT(DISTINCT counterparty) AS n FROM ledger_entries WHERE env = ? AND kind = 'owner_revenue' AND counterparty IS NOT NULL`,
    ),
    paidRequests: count(`SELECT COUNT(*) AS n FROM ledger_entries WHERE env = ? AND kind = 'revenue'`),
    hederaTxCount:
      count(`SELECT COUNT(*) AS n FROM ledger_entries WHERE env = ? AND chain = 'hedera' AND tx_id IS NOT NULL`) +
      count(`SELECT COUNT(*) AS n FROM ledger_entries WHERE env = ? AND hcs_seq IS NOT NULL`) +
      count(`SELECT COUNT(*) AS n FROM decisions WHERE env = ? AND hcs_seq IS NOT NULL`),
  };
}
