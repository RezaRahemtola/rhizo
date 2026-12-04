import type { Env } from "../config.js";
import { basescanTx, hashscanTx } from "../explorer.js";
import { OWNER_PAYMENT_NOTE } from "./capital.js";
import type { Db } from "./index.js";
import { formatUsdc } from "./ledger.js";

/**
 * One ledger row per paid request (kind `sale`, or `owner_sale` for owner payers): the customer
 * payment, the upstream cost, the refund and the margin. Metered sales are inserted `pending` before
 * the upstream call and finalized after the refund; only non-pending sales are published to HCS.
 * Columns: amount = paid, usd_value = paid - refund, tx_id = customer payment, counterparty = payer.
 */
export type SaleStatus = "pending" | "final" | "refund_owed";

export type SaleStart = {
  env: Env;
  payer: string;
  paidAtomic: bigint;
  customerTx: string;
  requestId: string;
  model: string;
  provider: string;
  owner: boolean;
};

export type SaleFinal = {
  upstreamCostAtomic: bigint;
  /** Base transaction of the upstream payment; absent when the cost is computed (link pending). */
  upstreamTx?: string;
  refundAtomic: bigint;
  refundTx?: string;
  /** The refund transfer failed; the amount is owed (refundTx, when set, may still have landed). */
  owed?: boolean;
  /** x402 scheme of the upstream payment; appended to the note. */
  upstreamScheme?: "exact" | "upto";
};

export const upstreamSchemeNote = (scheme: "exact" | "upto") => `upstream x402 ${scheme}`;

export class SaleReplayError extends Error {
  constructor(readonly customerTx: string) {
    super(`customer payment ${customerTx} is already recorded`);
    this.name = "SaleReplayError";
  }
}

const LEGACY_PAYMENT_KINDS = "('revenue', 'owner_revenue', 'sale', 'owner_sale')";

function insertSale(db: Db, s: SaleStart, status: SaleStatus, final?: SaleFinal): number {
  const refund = final?.refundAtomic ?? s.paidAtomic;
  const cost = final?.upstreamCostAtomic ?? 0n;
  const r = db
    .prepare(
      `INSERT INTO ledger_entries
         (ts, env, kind, chain, asset, amount, usd_value, counterparty, tx_id, explorer_url, link_status, request_id, note,
          model, upstream_provider, upstream_cost, upstream_tx, upstream_explorer_url, upstream_link,
          refund_amount, refund_tx, refund_explorer_url, margin, sale_status)
       VALUES (@ts, @env, @kind, 'hedera', 'USDC', @amount, @usdValue, @payer, @tx, @explorer, @link, @requestId, @note,
          @model, @provider, @cost, @upTx, @upUrl, @upLink, @refund, @refundTx, @refundUrl, @margin, @status)`,
    )
    .run({
      ts: new Date().toISOString(),
      env: s.env,
      kind: s.owner ? "owner_sale" : "sale",
      amount: formatUsdc(s.paidAtomic),
      usdValue: Number(formatUsdc(s.paidAtomic - refund)),
      payer: s.payer,
      tx: s.customerTx,
      explorer: hashscanTx(s.env, s.customerTx),
      link: final && (cost === 0n || final.upstreamTx) ? "linked" : "pending",
      requestId: s.requestId,
      note: s.owner ? OWNER_PAYMENT_NOTE : null,
      model: s.model,
      provider: s.provider,
      cost: formatUsdc(cost),
      upTx: final?.upstreamTx ?? null,
      upUrl: final?.upstreamTx ? basescanTx(final.upstreamTx) : null,
      upLink: cost === 0n ? null : final?.upstreamTx ? "linked" : "pending",
      refund: formatUsdc(refund),
      refundTx: final?.refundTx ?? null,
      refundUrl: final?.refundTx ? hashscanTx(s.env, final.refundTx) : null,
      margin: formatUsdc(s.paidAtomic - refund - cost),
      status,
    });
  return Number(r.lastInsertRowid);
}

/**
 * Inserts a pending sale with the worst case (full refund, no cost) before the upstream is paid.
 * Throws SaleReplayError when this customer payment is already in the ledger (any payment kind);
 * any other error means the ledger is unusable and the caller must not serve the request.
 */
export function beginSale(db: Db, s: SaleStart): number {
  return db.transaction(() => {
    const seen = db.prepare(`SELECT 1 FROM ledger_entries WHERE tx_id = ? AND kind IN ${LEGACY_PAYMENT_KINDS} LIMIT 1`).get(s.customerTx);
    if (seen) throw new SaleReplayError(s.customerTx);
    return insertSale(db, s, "pending");
  }).immediate();
}

export function finalizeSale(db: Db, id: number, f: SaleFinal): void {
  const row = db.prepare(`SELECT env, amount FROM ledger_entries WHERE id = ?`).get(id) as { env: Env; amount: string } | undefined;
  if (!row) throw new Error(`sale ${id} not found`);
  const paid = BigInt(row.amount.replace(".", ""));
  const linked = f.upstreamCostAtomic === 0n || f.upstreamTx !== undefined;
  const note = f.upstreamScheme ? upstreamSchemeNote(f.upstreamScheme) : null;
  db.prepare(
    `UPDATE ledger_entries SET usd_value = ?, link_status = ?, upstream_cost = ?, upstream_tx = ?, upstream_explorer_url = ?,
       upstream_link = ?, refund_amount = ?, refund_tx = ?, refund_explorer_url = ?, margin = ?, sale_status = ?,
       note = CASE WHEN ? IS NULL THEN note WHEN note IS NULL OR note = '' THEN ? ELSE note || '; ' || ? END
     WHERE id = ?`,
  ).run(
    Number(formatUsdc(paid - f.refundAtomic)),
    linked ? "linked" : "pending",
    formatUsdc(f.upstreamCostAtomic),
    f.upstreamTx ?? null,
    f.upstreamTx ? basescanTx(f.upstreamTx) : null,
    f.upstreamCostAtomic === 0n ? null : linked ? "linked" : "pending",
    formatUsdc(f.refundAtomic),
    f.refundTx ?? null,
    f.refundTx ? hashscanTx(row.env, f.refundTx) : null,
    formatUsdc(paid - f.refundAtomic - f.upstreamCostAtomic),
    f.owed ? "refund_owed" : "final",
    note,
    note,
    note,
    id,
  );
}

/** A sale with no upstream cost and no refund (flat-priced models), final at once. */
export function recordFlatSale(db: Db, s: SaleStart): number {
  return insertSale(db, s, "final", { upstreamCostAtomic: 0n, refundAtomic: 0n });
}

export type StaleSale = { id: number; ts: string; env: Env; txId: string; payer: string; amount: string };

export const COST_UNKNOWN_NOTE = "cost unknown";

/**
 * Marks every pending sale refund_owed. Only for boot: a single process has nothing in flight then, so
 * any pending sale was cut off mid-request. Its upstream cost is unknown (cleared, not 0) and the refund
 * may or may not have been sent before the crash.
 */
export function markPendingSalesOwed(db: Db): StaleSale[] {
  return db.transaction(() => {
    const rows = db
      .prepare(
        `SELECT id, ts, env, tx_id AS txId, counterparty AS payer, amount FROM ledger_entries
         WHERE kind IN ('sale', 'owner_sale') AND sale_status = 'pending'`,
      )
      .all() as StaleSale[];
    const mark = db.prepare(
      `UPDATE ledger_entries SET sale_status = 'refund_owed', upstream_cost = NULL, margin = NULL, link_status = 'pending',
         note = CASE WHEN note IS NULL OR note = '' THEN ? ELSE note || '; ' || ? END
       WHERE id = ?`,
    );
    for (const r of rows) mark.run(COST_UNKNOWN_NOTE, COST_UNKNOWN_NOTE, r.id);
    return rows;
  })();
}
