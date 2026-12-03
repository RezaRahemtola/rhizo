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

// Idempotent. Only touches the local row: HCS messages already published keep their original kind.
export function reclassifyOwnerPayments(db: Db, owners: readonly string[]): number {
  const rows = db
    .prepare(`SELECT id, counterparty FROM ledger_entries WHERE kind = 'revenue' AND counterparty IS NOT NULL`)
    .all() as { id: number; counterparty: string }[];
  const update = db.prepare(`UPDATE ledger_entries SET kind = 'capital_in', note = ? WHERE id = ?`);
  let n = 0;
  for (const r of rows) {
    if (isOwner(owners, r.counterparty)) {
      update.run(RECLASSIFIED_NOTE, r.id);
      n++;
    }
  }
  return n;
}
