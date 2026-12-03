import type { Env } from "../config.js";
import type { Db } from "./index.js";
import type { LedgerEntryInput } from "./ledger.js";

export const OWNER_PAYMENT_NOTE = "owner payment";
export const RECLASSIFIED_NOTE = "reclassified: owner payment";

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
    kind: owner ? "capital_in" : "revenue",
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

// Idempotent. Rows already on HCS are cleared so the publisher re-emits them as capital_in with a
// correction reference; the note must keep the "(was <topic>#<seq>)" suffix the encoder reads.
export function reclassifyOwnerPayments(db: Db, owners: readonly string[]): number {
  const rows = db
    .prepare(
      `SELECT id, counterparty, hcs_topic, hcs_seq FROM ledger_entries WHERE kind = 'revenue' AND counterparty IS NOT NULL`,
    )
    .all() as { id: number; counterparty: string; hcs_topic: string | null; hcs_seq: number | null }[];
  const plain = db.prepare(`UPDATE ledger_entries SET kind = 'capital_in', note = ? WHERE id = ?`);
  const published = db.prepare(
    `UPDATE ledger_entries SET kind = 'capital_in', note = ?, hcs_topic = NULL, hcs_seq = NULL, hcs_error = NULL WHERE id = ?`,
  );
  return db.transaction(() => {
    let n = 0;
    for (const r of rows) {
      if (!isOwner(owners, r.counterparty)) continue;
      if (r.hcs_seq != null && r.hcs_topic) published.run(`${RECLASSIFIED_NOTE} (was ${r.hcs_topic}#${r.hcs_seq})`, r.id);
      else plain.run(RECLASSIFIED_NOTE, r.id);
      n++;
    }
    return n;
  })();
}
