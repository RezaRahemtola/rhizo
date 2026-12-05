import type { Env } from "../config.js";
import { basescanTx, hashscanTx } from "../explorer.js";
import { OWNER_PAYMENT_NOTE } from "./capital.js";
import type { Db } from "./index.js";
import { formatHbar } from "../gateway/hbar.js";
import { formatUsdc, insertEntry } from "./ledger.js";

/**
 * One ledger row per paid request (kind `sale`, or `owner_sale` for owner payers): the customer
 * payment, the upstream cost, the refund and the margin. Metered sales are inserted `pending` before
 * the upstream call and finalized after the refund; only non-pending sales are published to HCS.
 * Columns: amount = paid, usd_value = paid - refund, tx_id = customer payment, counterparty = payer.
 * amount and refund_amount are in the paid asset (USDC or HBAR); paid_usd, usd_value, upstream_cost and
 * margin are USD. An HBAR payment is valued at the USD price it was converted from (its locked rate).
 */
export type SaleStatus = "pending" | "final" | "refund_owed";

export type SaleStart = {
  env: Env;
  payer: string;
  /** USD value, atomic USDC. */
  paidAtomic: bigint;
  /** Defaults to USDC. */
  asset?: "USDC" | "HBAR";
  /** Tinybars; required for HBAR. */
  paidNativeAtomic?: bigint;
  customerTx: string;
  requestId: string;
  model: string;
  provider: string;
  owner: boolean;
  /** Appended after the owner payment note, which must stay first. */
  note?: string;
};

export type SaleFinal = {
  upstreamCostAtomic: bigint;
  /** Base transaction of the upstream payment; absent when the cost is computed (link pending). */
  upstreamTx?: string;
  /** USD, atomic USDC. */
  refundAtomic: bigint;
  /** Tinybars actually refunded; required for HBAR sales. */
  refundNativeAtomic?: bigint;
  refundTx?: string;
  /** The refund transfer failed; the amount is owed (refundTx, when set, may still have landed). */
  owed?: boolean;
  /** x402 scheme of the upstream payment; appended to the note. */
  upstreamScheme?: "exact" | "upto";
  /** Base address the upstream payment goes to; lets the settlement linker match transfers. */
  upstreamPayTo?: string;
};

export const upstreamSchemeNote = (scheme: "exact" | "upto") => `upstream x402 ${scheme}`;

export class SaleReplayError extends Error {
  constructor(readonly customerTx: string) {
    super(`customer payment ${customerTx} is already recorded`);
    this.name = "SaleReplayError";
  }
}

const LEGACY_PAYMENT_KINDS = "('revenue', 'owner_revenue', 'sale', 'owner_sale')";

function nativeAmounts(s: SaleStart): { asset: "USDC" | "HBAR"; format: (n: bigint) => string; paid: bigint } {
  if (s.asset !== "HBAR") return { asset: "USDC", format: formatUsdc, paid: s.paidAtomic };
  if (s.paidNativeAtomic === undefined) throw new Error("HBAR sale without its tinybar amount");
  return { asset: "HBAR", format: formatHbar, paid: s.paidNativeAtomic };
}

function insertSale(db: Db, s: SaleStart, status: SaleStatus, final?: SaleFinal): number {
  const native = nativeAmounts(s);
  const refund = final?.refundAtomic ?? s.paidAtomic;
  const refundNative = native.asset === "USDC" ? refund : (final?.refundNativeAtomic ?? (final ? 0n : native.paid));
  const cost = final?.upstreamCostAtomic ?? 0n;
  const r = db
    .prepare(
      `INSERT INTO ledger_entries
         (ts, env, kind, chain, asset, amount, paid_usd, usd_value, counterparty, tx_id, explorer_url, link_status, request_id, note,
          model, upstream_provider, upstream_cost, upstream_tx, upstream_explorer_url, upstream_link, upstream_pay_to,
          refund_amount, refund_tx, refund_explorer_url, margin, sale_status)
       VALUES (@ts, @env, @kind, 'hedera', @asset, @amount, @paidUsd, @usdValue, @payer, @tx, @explorer, @link, @requestId, @note,
          @model, @provider, @cost, @upTx, @upUrl, @upLink, @upPayTo, @refund, @refundTx, @refundUrl, @margin, @status)`,
    )
    .run({
      ts: new Date().toISOString(),
      env: s.env,
      kind: s.owner ? "owner_sale" : "sale",
      asset: native.asset,
      amount: native.format(native.paid),
      paidUsd: formatUsdc(s.paidAtomic),
      usdValue: Number(formatUsdc(s.paidAtomic - refund)),
      payer: s.payer,
      tx: s.customerTx,
      explorer: hashscanTx(s.env, s.customerTx),
      link: final && (cost === 0n || final.upstreamTx) ? "linked" : "pending",
      requestId: s.requestId,
      note: [s.owner ? OWNER_PAYMENT_NOTE : undefined, s.note].filter(Boolean).join("; ") || null,
      model: s.model,
      provider: s.provider,
      cost: formatUsdc(cost),
      upTx: final?.upstreamTx ?? null,
      upUrl: final?.upstreamTx ? basescanTx(final.upstreamTx) : null,
      upLink: cost === 0n ? null : final?.upstreamTx ? "linked" : "pending",
      upPayTo: final?.upstreamPayTo?.toLowerCase() ?? null,
      refund: native.format(refundNative),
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
  const row = db.prepare(`SELECT env, asset, amount, paid_usd FROM ledger_entries WHERE id = ?`).get(id) as
    | { env: Env; asset: string; amount: string; paid_usd: string | null }
    | undefined;
  if (!row) throw new Error(`sale ${id} not found`);
  const hbar = row.asset === "HBAR";
  if (hbar && (row.paid_usd === null || f.refundNativeAtomic === undefined)) throw new Error(`HBAR sale ${id} needs paid_usd and refundNativeAtomic`);
  const paid = BigInt((row.paid_usd ?? row.amount).replace(".", ""));
  const refundShown = hbar ? formatHbar(f.refundNativeAtomic!) : formatUsdc(f.refundAtomic);
  const linked = f.upstreamCostAtomic === 0n || f.upstreamTx !== undefined;
  const note = f.upstreamScheme ? upstreamSchemeNote(f.upstreamScheme) : null;
  db.prepare(
    `UPDATE ledger_entries SET usd_value = ?, link_status = ?, upstream_cost = ?, upstream_tx = ?, upstream_explorer_url = ?,
       upstream_link = ?, refund_amount = ?, refund_tx = ?, refund_explorer_url = ?, margin = ?, sale_status = ?, upstream_pay_to = COALESCE(?, upstream_pay_to),
       note = CASE WHEN ? IS NULL THEN note WHEN note IS NULL OR note = '' THEN ? ELSE note || '; ' || ? END
     WHERE id = ?`,
  ).run(
    Number(formatUsdc(paid - f.refundAtomic)),
    linked ? "linked" : "pending",
    formatUsdc(f.upstreamCostAtomic),
    f.upstreamTx ?? null,
    f.upstreamTx ? basescanTx(f.upstreamTx) : null,
    f.upstreamCostAtomic === 0n ? null : linked ? "linked" : "pending",
    refundShown,
    f.refundTx ?? null,
    f.refundTx ? hashscanTx(row.env, f.refundTx) : null,
    formatUsdc(paid - f.refundAtomic - f.upstreamCostAtomic),
    f.owed ? "refund_owed" : "final",
    f.upstreamPayTo?.toLowerCase() ?? null,
    note,
    note,
    note,
    id,
  );
}

/**
 * A sale with no refund, final at once: flat-priced models (no upstream cost), or a resold purchase whose
 * upstream cost is known (upstream_link 'pending' until the linker finds its Base transfer when no tx is given).
 */
export function recordFlatSale(db: Db, s: SaleStart, upstream?: { costAtomic: bigint; payTo?: string; tx?: string }): number {
  return insertSale(db, s, "final", {
    upstreamCostAtomic: upstream?.costAtomic ?? 0n,
    refundAtomic: 0n,
    ...(upstream?.tx ? { upstreamTx: upstream.tx } : {}),
    ...(upstream?.payTo ? { upstreamPayTo: upstream.payTo } : {}),
  });
}

export type UpstreamLoss = { env: Env; requestId: string; costAtomic: bigint; payTo?: string; tx?: string; note: string };

/**
 * An upstream payment no sale covers, booked as a negative `upstream_cost` row on Base. With a tx, upstream_tx keeps
 * the upstream linker from giving that transfer to a sale; without one, the row is upstream_link 'pending' with its
 * pay-to so the linker can attach the transfer.
 */
export function recordUpstreamLoss(db: Db, e: UpstreamLoss): number {
  return db.transaction(() => {
    const id = insertEntry(db, {
      env: e.env,
      kind: "upstream_cost",
      chain: "base",
      asset: "USDC",
      amount: formatUsdc(-e.costAtomic),
      usdValue: -Number(e.costAtomic) / 1e6,
      counterparty: e.payTo,
      txId: e.tx,
      explorerUrl: e.tx ? basescanTx(e.tx) : undefined,
      linkStatus: e.tx ? "linked" : "pending",
      requestId: e.requestId,
      note: e.note,
    });
    db.prepare(
      `UPDATE ledger_entries SET upstream_cost = ?, upstream_pay_to = ?, upstream_tx = ?, upstream_explorer_url = ?, upstream_link = ? WHERE id = ?`,
    ).run(formatUsdc(e.costAtomic), e.payTo?.toLowerCase() ?? null, e.tx ?? null, e.tx ? basescanTx(e.tx) : null, e.tx ? "linked" : "pending", id);
    return id;
  })();
}

/** Note of an upstream_cost loss for credits delivered unpaid; the payer in it is what unpaidDeliveryOf matches. */
export function unpaidDeliveryNote(messageHash: string, payer: string): string {
  return `unpaid delivery: ${messageHash} (payer ${payer})`;
}

/** Whether a Hedera payer has any unpaid delivery booked on env. */
export function hasUnpaidDelivery(db: Db, env: Env, payer: string): boolean {
  return (
    db
      .prepare(`SELECT 1 FROM ledger_entries WHERE env = ? AND kind = 'upstream_cost' AND note LIKE 'unpaid delivery: %' AND substr(note, -length(?)) = ? LIMIT 1`)
      .get(env, `(payer ${payer})`, `(payer ${payer})`) !== undefined
  );
}

/** USD lost to unpaid deliveries on env booked at or after sinceIso (an ISO timestamp, compared as text like ts). */
export function unpaidDeliveryUsdSince(db: Db, env: Env, sinceIso: string): number {
  const r = db
    .prepare(`SELECT COALESCE(SUM(-usd_value), 0) AS usd FROM ledger_entries WHERE env = ? AND kind = 'upstream_cost' AND note LIKE 'unpaid delivery: %' AND ts >= ?`)
    .get(env, sinceIso) as { usd: number };
  return r.usd;
}

export type StaleSale = { id: number; ts: string; env: Env; txId: string; payer: string; asset: string; amount: string };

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
        `SELECT id, ts, env, tx_id AS txId, counterparty AS payer, asset, amount FROM ledger_entries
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
