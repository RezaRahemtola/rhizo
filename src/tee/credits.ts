import type { Env } from "../config.js";
import type { Db } from "../db/index.js";
import { formatUsdc, insertEntry } from "../db/ledger.js";
import { basescanTx } from "../explorer.js";
import type { Action } from "../agent/actions.js";
import type { PaidFetch, Payment } from "../base/x402client.js";
import { USDC_ATOMIC_PER_USD, buyCredits, paymentOf, type CreditBuy } from "../compute/aleph.js";

/**
 * The credits endpoint answers without the settle tx; a row without one stays upstream_link 'pending' with
 * upstream_cost/upstream_pay_to so the upstream linker can match its Base transfer.
 */
function recordComputeCost(db: Db, env: Env, p: Payment, decisionId: number, messageHash?: string): void {
  const id = insertEntry(db, {
    env,
    kind: "compute_cost",
    chain: "base",
    asset: "USDC",
    amount: formatUsdc(-p.amountAtomic),
    usdValue: -Number(p.amountAtomic) / USDC_ATOMIC_PER_USD,
    txId: p.transaction,
    explorerUrl: p.transaction ? basescanTx(p.transaction) : undefined,
    linkStatus: p.transaction ? "linked" : "pending",
    decisionId,
    note: `Aleph credits: ${messageHash ?? "unconfirmed"}`,
  });
  db.prepare(
    `UPDATE ledger_entries SET upstream_cost = ?, upstream_pay_to = ?, upstream_tx = ?, upstream_explorer_url = ?, upstream_link = ? WHERE id = ?`,
  ).run(
    formatUsdc(p.amountAtomic),
    p.payTo ?? null,
    p.transaction ?? null,
    p.transaction ? basescanTx(p.transaction) : null,
    p.transaction ? "linked" : "pending",
    id,
  );
}

export type CreditBuyDeps = { db: Db; env: Env; paidFetch: PaidFetch; url: string; owner: string; decisionId: number };

/** Writes a compute_cost row for any settled payment, including one whose call then failed. */
export async function executeCreditBuy(a: Extract<Action, { type: "buy_compute_credits" }>, deps: CreditBuyDeps): Promise<string> {
  let out: CreditBuy;
  try {
    out = await buyCredits(a.usd, deps);
  } catch (err) {
    const p = paymentOf(err);
    if (p) recordComputeCost(deps.db, deps.env, p, deps.decisionId);
    throw err;
  }
  recordComputeCost(deps.db, deps.env, { amountAtomic: out.paidAtomic, transaction: out.tx, payTo: out.payTo }, deps.decisionId, out.messageHash);
  return `bought ${a.usd} USD of Aleph credits, message ${out.messageHash}${out.tx ? `, tx ${out.tx}` : ""}`;
}
