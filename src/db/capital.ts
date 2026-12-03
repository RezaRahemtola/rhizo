import type { Env } from "../config.js";
import type { Db } from "./index.js";
import type { LedgerEntryInput } from "./ledger.js";

export const OWNER_PAYMENT_NOTE = "owner payment";
export const RECLASSIFIED_NOTE = "reclassified: owner revenue";

// EVM addresses compare case-insensitively; Hedera account IDs exactly.
export function isOwner(owners: readonly string[], who: string | null | undefined): boolean {
  if (!who) return false;
  const evm = /^0x[0-9a-f]{40}$/i.test(who);
  return owners.some((o) => (evm ? o.toLowerCase() === who.toLowerCase() : o === who));
}

export type Settlement = {
  env: Env;
  amount: string;
  payer: string;
  txId: string;
  explorerUrl: string;
  requestId: string;
};

export function settlementEntry(s: Settlement, owners: readonly string[]): LedgerEntryInput {
  const owner = isOwner(owners, s.payer);
  return {
    env: s.env,
    kind: owner ? "owner_revenue" : "revenue",
    chain: "hedera",
    asset: "USDC",
    amount: s.amount,
    usdValue: Number(s.amount),
    counterparty: s.payer,
    txId: s.txId,
    explorerUrl: s.explorerUrl,
    requestId: s.requestId,
    note: owner ? OWNER_PAYMENT_NOTE : undefined,
  };
}

// Idempotent. Moves owner revenue rows, and capital_in rows from an earlier owner-payment classification,
// to owner_revenue. Rows already on HCS are cleared so the publisher re-emits them with a correction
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
  const update = db.prepare(
    `UPDATE ledger_entries SET kind = 'owner_revenue', note = ?, hcs_topic = ?, hcs_seq = ?, hcs_error = ? WHERE id = ?`,
  );
  return db.transaction(() => {
    for (const r of [...revenue, ...legacy]) {
      if (r.hcs_seq != null && r.hcs_topic) {
        update.run(`${RECLASSIFIED_NOTE} (was ${r.hcs_topic}#${r.hcs_seq})`, null, null, null, r.id);
        continue;
      }
      const ref = r.note?.match(/\(was [^)]+\)/)?.[0];
      const note = ref ? `${RECLASSIFIED_NOTE} ${ref}` : RECLASSIFIED_NOTE;
      update.run(note, null, null, null, r.id);
    }
    return revenue.length + legacy.length;
  })();
}
