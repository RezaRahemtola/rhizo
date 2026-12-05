import type { Env } from "../config.js";
import { toDecisionRow, type DecisionRow } from "./decisions.js";
import type { Db } from "./index.js";

export type LedgerKind =
  | "revenue"
  | "refund"
  | "upstream_cost"
  | "agent_inference_cost"
  | "compute_cost"
  | "hedera_fee"
  | "trade_open"
  | "trade_close"
  | "trade_settlement"
  | "trading_fee"
  | "swap"
  | "bridge"
  | "transfer"
  | "yield"
  | "owner_revenue"
  | "capital_in"
  | "capital_out"
  | "sale"
  | "owner_sale";

/** Present on `sale` / `owner_sale` rows (see db/sales.ts); null on other kinds. */
export type SaleFields = {
  model: string | null;
  upstreamProvider: string | null;
  upstreamCost: string | null;
  upstreamTx: string | null;
  upstreamExplorerUrl: string | null;
  upstreamLink: "linked" | "pending" | "unmatched" | null;
  refundAmount: string | null;
  refundTx: string | null;
  refundExplorerUrl: string | null;
  margin: string | null;
  saleStatus: "pending" | "final" | "refund_owed" | null;
  /** USD value of the payment; amount is in the paid asset (see db/sales.ts). */
  paidUsd: string | null;
};

export type LedgerEntryInput = {
  ts?: string;
  /** True when ts is the on-chain time of txId. */
  tsOnChain?: boolean;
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
} & SaleFields;

export type Summary = {
  revenueUsd: number;
  costsUsd: number;
  /** Part of costsUsd: the agent's own reasoning, paid upstream at cost. */
  agentInferenceUsd: number;
  tradingPnlUsd: number;
  /** Aave interest and LP gains realised on withdrawal; already part of netUsd. */
  yieldUsd: number;
  /** Owner payments minus refunds. */
  ownerRevenueUsd: number;
  ownerRequests: number;
  /** Upstream cost of owner requests; excluded from costsUsd. */
  ownerCostUsd: number;
  ownerNetUsd: number;
  capitalInUsd: number;
  capitalOutUsd: number;
  netUsd: number;
  uniquePayers: number;
  ownerPayers: number;
  paidRequests: number;
  hederaTxCount: number;
  /** Aleph credit sales to external payers; already part of revenueUsd and costsUsd. */
  computeCredits: ComputeCreditsSummary;
};

export type ComputeCreditsSummary = {
  count: number;
  /** Paid by customers, before refunds. */
  volumeUsd: number;
  revenueUsd: number;
  costUsd: number;
  marginUsd: number;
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
         (ts, env, kind, chain, asset, amount, usd_value, counterparty, tx_id, explorer_url, link_status, request_id, decision_id, note, ts_onchain)
       VALUES (@ts, @env, @kind, @chain, @asset, @amount, @usdValue, @counterparty, @txId, @explorerUrl, @linkStatus, @requestId, @decisionId, @note, @tsOnChain)`,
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
      tsOnChain: e.tsOnChain ? 1 : null,
    });
  return Number(r.lastInsertRowid);
}

// Table names are interpolated into SQL: the union type is the only guard, never pass user input.
export function setHcsSeq(db: Db, table: "ledger_entries" | "decisions", id: number, topic: string, seq: number, txId?: string): void {
  db.prepare(`UPDATE ${table} SET hcs_topic = ?, hcs_seq = ? WHERE id = ?`).run(topic, seq, id);
  if (txId && table === "ledger_entries") db.prepare(`UPDATE ledger_entries SET hcs_tx = ? WHERE id = ?`).run(txId, id);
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
  // A pending sale is still being served; it is published once, in its final form.
  const pendingSale = table === "ledger_entries" ? ` AND COALESCE(sale_status, '') <> 'pending'` : "";
  const rows = db
    .prepare(`SELECT * FROM ${table} WHERE hcs_seq IS NULL AND hcs_error IS NULL${pendingSale}${filter} ORDER BY id LIMIT ?`)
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
    model: r.model ?? null,
    upstreamProvider: r.upstream_provider ?? null,
    upstreamCost: r.upstream_cost ?? null,
    upstreamTx: r.upstream_tx ?? null,
    upstreamExplorerUrl: r.upstream_explorer_url ?? null,
    upstreamLink: r.upstream_link ?? null,
    refundAmount: r.refund_amount ?? null,
    refundTx: r.refund_tx ?? null,
    refundExplorerUrl: r.refund_explorer_url ?? null,
    margin: r.margin ?? null,
    saleStatus: r.sale_status ?? null,
    paidUsd: r.paid_usd ?? null,
  };
}

export function listEntries(db: Db, env: Env, limit: number, offset: number): LedgerRow[] {
  return db
    .prepare(`SELECT * FROM ledger_entries WHERE env = ? ORDER BY ts DESC, id DESC LIMIT ? OFFSET ?`)
    .all(env, limit, offset)
    .map(toLedgerRow);
}

const round6 = (n: number) => Math.round(n * 1e6) / 1e6;

// Cost kinds are recorded negative; abs() keeps the sum correct if a caller records them positive. A swap's
// usd_value is its net value change (out minus in at the oracle price), so it is summed with its sign.
// Yield rows are income (netUsd only). Transfers, owner revenue and capital rows are excluded from revenue, costs, P&L and external counts;
// owner revenue and capital have their own fields. Sales: usd_value is paid minus refund. Everything
// about owner requests (payments, refunds, upstream cost) goes to the owner fields, so revenue,
// costs and net reflect external customers only. Legacy revenue, refund and upstream_cost rows from
// before sales existed are still summed; a legacy upstream_cost row is an owner cost when its
// request_id belongs to an owner_revenue row.
export function summary(db: Db, env: Env): Summary {
  const sum = (where: string) =>
    (db.prepare(`SELECT COALESCE(SUM(usd_value), 0) AS v FROM ledger_entries WHERE env = ? AND ${where}`).get(env) as { v: number }).v;
  const sumAbs = (where: string) =>
    (db.prepare(`SELECT COALESCE(SUM(ABS(usd_value)), 0) AS v FROM ledger_entries WHERE env = ? AND ${where}`).get(env) as { v: number }).v;
  const sumText = (col: string, where: string) =>
    (
      db
        .prepare(`SELECT COALESCE(SUM(CAST(${col} AS REAL)), 0) AS v FROM ledger_entries WHERE env = ? AND ${where}`)
        .get(env) as { v: number }
    ).v;
  const count = (sql: string) => (db.prepare(sql).get(env) as { n: number }).n;

  // Legacy refunds to owner payers carry the owner payment note and reduce owner revenue instead.
  const ownerNote = "note LIKE 'owner payment%'";
  const revenueUsd = round6(
    sum("kind IN ('revenue', 'sale')") - sumAbs(`kind = 'refund' AND (note IS NULL OR NOT ${ownerNote})`),
  );
  // NULL request_ids must stay out of IN / NOT IN (three-valued logic would drop the row from both sides).
  const ownerRequestIds = `(SELECT request_id FROM ledger_entries WHERE kind = 'owner_revenue' AND request_id IS NOT NULL)`;
  const ownerLegacyCost = `kind = 'upstream_cost' AND request_id IS NOT NULL AND request_id IN ${ownerRequestIds}`;
  const notOwnerLegacyCost = `(kind <> 'upstream_cost' OR request_id IS NULL OR request_id NOT IN ${ownerRequestIds})`;
  const costsUsd = round6(
    sumAbs(`kind IN ('upstream_cost','agent_inference_cost','compute_cost','hedera_fee','trading_fee','bridge') AND ${notOwnerLegacyCost}`) +
      sumText("upstream_cost", "kind = 'sale'") -
      sum("kind = 'swap'"),
  );
  const ownerRevenueUsd = round6(sum("kind IN ('owner_revenue', 'owner_sale')") - sumAbs(`kind = 'refund' AND ${ownerNote}`));
  const ownerCostUsd = round6(sumAbs(ownerLegacyCost) + sumText("upstream_cost", "kind = 'owner_sale'"));
  const tradingPnlUsd = round6(sum("kind IN ('trade_open','trade_close','trade_settlement')"));
  const yieldUsd = round6(sum("kind = 'yield'"));
  // Pending sales hold a worst-case full refund and no cost yet, so they stay out.
  const credits = `kind = 'sale' AND model = 'aleph-credits' AND sale_status <> 'pending'`;
  const creditRevenueUsd = round6(sum(credits));
  const creditCostUsd = round6(sumText("upstream_cost", credits));
  return {
    revenueUsd,
    costsUsd,
    computeCredits: {
      count: count(`SELECT COUNT(*) AS n FROM ledger_entries WHERE env = ? AND ${credits}`),
      volumeUsd: round6(sumText("paid_usd", credits)),
      revenueUsd: creditRevenueUsd,
      costUsd: creditCostUsd,
      marginUsd: round6(creditRevenueUsd - creditCostUsd),
    },
    agentInferenceUsd: round6(sumAbs("kind = 'agent_inference_cost'")),
    tradingPnlUsd,
    yieldUsd,
    ownerRevenueUsd,
    ownerCostUsd,
    ownerNetUsd: round6(ownerRevenueUsd - ownerCostUsd),
    ownerRequests: count(`SELECT COUNT(*) AS n FROM ledger_entries WHERE env = ? AND kind IN ('owner_revenue', 'owner_sale')`),
    capitalInUsd: round6(sumAbs("kind = 'capital_in'")),
    capitalOutUsd: round6(sumAbs("kind = 'capital_out'")),
    netUsd: round6(revenueUsd - costsUsd + tradingPnlUsd + yieldUsd),
    uniquePayers: count(
      `SELECT COUNT(DISTINCT counterparty) AS n FROM ledger_entries WHERE env = ? AND kind IN ('revenue', 'sale') AND counterparty IS NOT NULL`,
    ),
    ownerPayers: count(
      `SELECT COUNT(DISTINCT counterparty) AS n FROM ledger_entries WHERE env = ? AND kind IN ('owner_revenue', 'owner_sale') AND counterparty IS NOT NULL`,
    ),
    paidRequests: count(`SELECT COUNT(*) AS n FROM ledger_entries WHERE env = ? AND kind IN ('revenue', 'sale')`),
    hederaTxCount:
      count(`SELECT COUNT(*) AS n FROM ledger_entries WHERE env = ? AND chain = 'hedera' AND tx_id IS NOT NULL`) +
      count(`SELECT COUNT(*) AS n FROM ledger_entries WHERE env = ? AND refund_tx IS NOT NULL`) +
      count(`SELECT COUNT(*) AS n FROM ledger_entries WHERE env = ? AND hcs_seq IS NOT NULL`) +
      count(`SELECT COUNT(*) AS n FROM decisions WHERE env = ? AND hcs_seq IS NOT NULL`),
  };
}

export type CapitalBreakdownItem = {
  chain: string;
  asset: string;
  label: string;
  /** Net native amount (in minus out), decimal string. */
  amount: string;
  usd: number;
};

const CAPITAL_LABELS: Record<string, string> = {
  "hedera:HBAR": "HBAR",
  "hedera:USDC": "USDC (Hedera)",
  "base:USDC": "USDC (Base)",
  "base:ETH": "ETH (Base)",
};
const SCALE = 18;

function toScaled(dec: string): bigint {
  const neg = dec.startsWith("-");
  const [i, f = ""] = dec.replace(/^[-+]/, "").split(".");
  const v = BigInt(i || "0") * 10n ** BigInt(SCALE) + BigInt(f.slice(0, SCALE).padEnd(SCALE, "0"));
  return neg ? -v : v;
}

function fromScaled(v: bigint): string {
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const frac = (abs % 10n ** BigInt(SCALE)).toString().padStart(SCALE, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${abs / 10n ** BigInt(SCALE)}${frac ? `.${frac}` : ""}`;
}

/** Net capital per (chain, asset), non-zero entries only. Direction comes from the kind, not the amount's sign. */
export function capitalBreakdown(db: Db, env: Env): CapitalBreakdownItem[] {
  const rows = db
    .prepare(`SELECT kind, chain, asset, amount, usd_value AS usd FROM ledger_entries WHERE env = ? AND kind IN ('capital_in', 'capital_out') ORDER BY id`)
    .all(env) as { kind: string; chain: string; asset: string; amount: string; usd: number }[];
  const groups = new Map<string, { chain: string; asset: string; amount: bigint; usd: number }>();
  for (const r of rows) {
    const key = `${r.chain}:${r.asset}`;
    const g = groups.get(key) ?? { chain: r.chain, asset: r.asset, amount: 0n, usd: 0 };
    const sign = r.kind === "capital_in" ? 1 : -1;
    const n = toScaled(r.amount);
    g.amount += BigInt(sign) * (n < 0n ? -n : n);
    g.usd += sign * Math.abs(r.usd);
    groups.set(key, g);
  }
  return [...groups.values()]
    .map((g) => ({
      chain: g.chain,
      asset: g.asset,
      label: CAPITAL_LABELS[`${g.chain}:${g.asset}`] ?? `${g.asset} (${g.chain.charAt(0).toUpperCase()}${g.chain.slice(1)})`,
      amount: fromScaled(g.amount),
      usd: round6(g.usd),
    }))
    .filter((g) => g.amount !== "0");
}
