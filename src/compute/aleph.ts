import { isAddress } from "viem";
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

/** Upper bound on one Aleph API call, body included. */
export const ALEPH_TIMEOUT_MS = 8000;

async function getJson(fetchFn: typeof fetch, url: string, timeoutMs: number): Promise<any> {
  const r = await fetchFn(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!r.ok) throw new Error(`${url} answered ${r.status}`);
  return r.json();
}

function finite(v: unknown, what: string): number {
  const n = typeof v === "string" ? Number(v) : v;
  if (typeof n !== "number" || !Number.isFinite(n)) throw new Error(`Aleph API: no ${what}`);
  return n;
}

export async function readCompute(owner: string, apiBase: string, fetchFn: typeof fetch = fetch, timeoutMs = ALEPH_TIMEOUT_MS): Promise<Compute> {
  const [balance, costs] = await Promise.all([
    getJson(fetchFn, `${apiBase}/api/v0/addresses/${owner}/balance`, timeoutMs),
    getJson(fetchFn, `${apiBase}/api/v0/costs?address=${owner}`, timeoutMs),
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

/** Largest single order. */
export const CREDIT_MAX_USD = 5;
/** Base USDC that compute credit purchases never touch: it pays inference upstreams. */
export const CREDIT_FLOAT_FLOOR_ATOMIC = 1_000_000n;
const MIN_FEE_ATOMIC = 3_000n;

/** USDC atomic price of a USD credit amount: usd + max(5% of usd, $0.003), rounded up. */
export function creditPriceAtomic(usd: number): bigint {
  const base = BigInt(Math.round(usd * USDC_ATOMIC_PER_USD));
  const pct = (base * 5n + 99n) / 100n;
  return base + (pct > MIN_FEE_ATOMIC ? pct : MIN_FEE_ATOMIC);
}

/** All-lower or all-upper hex skips the EIP-55 check; mixed case must match the checksum. */
function validAddress(a: string): boolean {
  const hex = a.slice(2);
  const uniform = hex === hex.toLowerCase() || hex === hex.toUpperCase();
  return isAddress(a, { strict: !uniform });
}

// A Hedera long-zero address (12 zero bytes, then the account number) is derived from an account id, not a key:
// nothing can sign for it on Aleph, so credits sent there are unusable.
const LONG_ZERO_RE = /^0x0{24}[0-9a-f]{16}$/i;
const ZERO_RE = /^0x0{40}$/;

/** Error message for an address that cannot hold usable Aleph credits, else undefined. */
export function checkAlephAddress(address: unknown): string | undefined {
  if (typeof address !== "string" || !validAddress(address)) return "address must be a valid 0x address (checksum mismatch or malformed)";
  if (ZERO_RE.test(address)) return "address must not be the zero address";
  if (LONG_ZERO_RE.test(address)) return "this is a Hedera long-zero address with no key on Aleph; use the EVM address derived from an ECDSA key";
  return undefined;
}

/** Validates a credit order body: address per checkAlephAddress, number usd in range with at most 6 decimals. */
export function parseCreditOrder(body: unknown): { address: `0x${string}`; usd: number } | { error: string } {
  const b = body as { address?: unknown; usd?: unknown } | null;
  const address = b?.address;
  const addressError = checkAlephAddress(address);
  if (addressError) return { error: addressError };
  const usd = b?.usd;
  if (typeof usd !== "number" || !Number.isFinite(usd)) return { error: "usd must be a number" };
  if (usd < CREDIT_MIN_USD || usd > CREDIT_MAX_USD) return { error: `usd must be between ${CREDIT_MIN_USD} and ${CREDIT_MAX_USD}` };
  if (Math.round(usd * USDC_ATOMIC_PER_USD) / USDC_ATOMIC_PER_USD !== usd) return { error: "usd has at most 6 decimals" };
  return { address: address as `0x${string}`, usd };
}
