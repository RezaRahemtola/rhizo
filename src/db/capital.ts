import type { Db } from "./index.js";

export const OWNER_PAYMENT_NOTE = "owner payment";
export const RECLASSIFIED_NOTE = "reclassified: owner revenue";
export const RECLASSIFIED_SALE_NOTE = "reclassified: owner sale";

// EVM addresses compare case-insensitively; Hedera account IDs exactly.
export function isOwner(owners: readonly string[], who: string | null | undefined): boolean {
  if (!who) return false;
  const evm = /^0x[0-9a-f]{40}$/i.test(who);
  return owners.some((o) => (evm ? o.toLowerCase() === who.toLowerCase() : o === who));
}

// Idempotent. Moves owner revenue rows, and capital_in rows from an earlier owner-payment classification,
// to owner_revenue, and owner `sale` rows to owner_sale. Rows already on HCS are cleared so the publisher re-emits them with a correction
// reference; the note must keep the "(was <topic>#<seq>)" suffix the encoder reads.
export function reclassifyOwnerPayments(db: Db, owners: readonly string[]): number {
  type R = { id: number; counterparty: string | null; note: string | null; hcs_topic: string | null; hcs_seq: number | null };
  const revenue = (
    db
      .prepare(
        `SELECT id, counterparty, note, hcs_topic, hcs_seq FROM ledger_entries WHERE kind = 'revenue' AND counterparty IS NOT NULL`,
      )
      .all() as (R & { counterparty: string })[]
  ).filter((r) => isOwner(owners, r.counterparty));
  const legacy = (
    db
      .prepare(
        `SELECT id, counterparty, note, hcs_topic, hcs_seq FROM ledger_entries
         WHERE kind = 'capital_in' AND tx_id IS NOT NULL
           AND (note LIKE 'owner payment%' OR note LIKE 'reclassified: owner payment%')`,
      )
      .all() as R[]
  ).filter((r) => isOwner(owners, r.counterparty));
  const sales = (
    db
      .prepare(`SELECT id, counterparty, note, hcs_topic, hcs_seq FROM ledger_entries WHERE kind = 'sale' AND counterparty IS NOT NULL`)
      .all() as (R & { counterparty: string })[]
  ).filter((r) => isOwner(owners, r.counterparty));
  const update = db.prepare(
    `UPDATE ledger_entries SET kind = ?, note = ?, hcs_topic = ?, hcs_seq = ?, hcs_error = ? WHERE id = ?`,
  );
  const move = (r: R, kind: "owner_revenue" | "owner_sale", label: string) => {
    if (r.hcs_seq != null && r.hcs_topic) {
      update.run(kind, `${label} (was ${r.hcs_topic}#${r.hcs_seq})`, null, null, null, r.id);
      return;
    }
    const ref = r.note?.match(/\(was [^)]+\)/)?.[0];
    update.run(kind, ref ? `${label} ${ref}` : label, null, null, null, r.id);
  };
  return db.transaction(() => {
    for (const r of [...revenue, ...legacy]) move(r, "owner_revenue", RECLASSIFIED_NOTE);
    for (const r of sales) move(r, "owner_sale", RECLASSIFIED_SALE_NOTE);
    return revenue.length + legacy.length + sales.length;
  })();
}
