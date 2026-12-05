import type { Env } from "../config.js";
import type { Db } from "../db/index.js";
import { formatUsdc, insertEntry } from "../db/ledger.js";
import { basescanTx } from "../explorer.js";
import type { Action } from "../agent/actions.js";
import type { PaidFetch, Payment } from "../base/x402client.js";

/** Aleph raw credits per USD, on the balance API and the LibertAI x402 endpoint alike. */
export const CREDITS_PER_USD = 1_000_000;
/** USDC has 6 decimals: atomic units per USD paid over x402. */
export const USDC_ATOMIC_PER_USD = 1_000_000;
/** Smallest amount the LibertAI credits endpoint accepts. */
export const CREDIT_MIN_USD = 0.005;

export type Compute = {
  /** Raw credits. */
  credits: number;
  /** Raw credits per hour over all of the owner's credit-paid resources. */
  costPerHour: number;
  /** Null without a cost. */
  runwayDays: number | null;
};

async function getJson(fetchFn: typeof fetch, url: string): Promise<any> {
  const r = await fetchFn(url);
  if (!r.ok) throw new Error(`${url} answered ${r.status}`);
  return r.json();
}

function finite(v: unknown, what: string): number {
  const n = typeof v === "string" ? Number(v) : v;
  if (typeof n !== "number" || !Number.isFinite(n)) throw new Error(`Aleph API: no ${what}`);
  return n;
}

export async function readCompute(owner: string, apiBase: string, fetchFn: typeof fetch = fetch): Promise<Compute> {
  const [balance, costs] = await Promise.all([
    getJson(fetchFn, `${apiBase}/api/v0/addresses/${owner}/balance`),
    getJson(fetchFn, `${apiBase}/api/v0/costs?address=${owner}`),
  ]);
  const credits = finite(balance?.credit_balance, "credit_balance");
  // total_cost_credit is a per-second rate: an account with ~450 resources reports ~1307, i.e. ~$4.7/h.
  const costPerHour = finite(costs?.summary?.total_cost_credit, "summary.total_cost_credit") * 3600;
  const runwayDays = costPerHour > 0 ? credits / (costPerHour * 24) : null;
  return { credits, costPerHour, runwayDays };
}

export type CreditBuy = { messageHash: string; paidAtomic: bigint; tx?: string; payTo?: string };

/** Set on errors thrown by buyCredits once the endpoint reported a settled payment. */
export const paymentOf = (err: unknown): Payment | undefined => (err as { payment?: Payment } | null)?.payment;

export async function buyCredits(usd: number, deps: { paidFetch: PaidFetch; url: string; owner: string }): Promise<CreditBuy> {
  let payment: Payment | undefined;
  try {
    const r = await deps.paidFetch(deps.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ address: deps.owner, amount: usd }),
    });
    payment = deps.paidFetch.takePayment();
    const text = await r.text();
    if (!r.ok) throw new Error(`credits endpoint answered ${r.status}: ${text.slice(0, 200)}`);
    const hash = (JSON.parse(text) as { item_hash?: unknown }).item_hash;
    if (typeof hash !== "string" || !hash) throw new Error(`credits endpoint returned no item_hash: ${text.slice(0, 200)}`);
    // Credits issued without a PAYMENT-RESPONSE were still paid for: count the requested amount.
    return {
      messageHash: hash,
      paidAtomic: payment?.amountAtomic ?? BigInt(Math.round(usd * USDC_ATOMIC_PER_USD)),
      tx: payment?.transaction,
      payTo: payment?.payTo ?? deps.paidFetch.signedPayTo(),
    };
  } catch (err) {
    payment ??= deps.paidFetch.takePayment();
    if (payment) payment.payTo ??= deps.paidFetch.signedPayTo();
    if (payment && err && typeof err === "object") Object.assign(err, { payment });
    throw err;
  }
}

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
