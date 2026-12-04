import { AccountId, Client, TransferTransaction } from "@hiero-ledger/sdk";
import type { Config, Env } from "../config.js";
import { OWNER_PAYMENT_NOTE } from "../db/capital.js";
import type { Db } from "../db/index.js";
import { REFUND_PENDING_NOTE, deleteEntry, formatUsdc, insertEntry, updateEntry, type LedgerEntryInput } from "../db/ledger.js";
import { basescanTx, hashscanTx } from "../explorer.js";
import { hederaClient } from "../hcs/client.js";
import { markupAtomic, refundAtomic } from "./pricing.js";
import { USDC_ID } from "./x402.js";

/** Kept from each refund to cover the Hedera transfer. */
export const REFUND_FEE_ATOMIC = 1000n;
export const REFUND_OWED_NOTE = "refund_owed";
export { REFUND_PENDING_NOTE };

/**
 * Returns the transaction id. Errors thrown after the transaction id was fixed carry it as `txId`:
 * the transfer may still have gone through, so a retry must check that receipt first.
 */
export type RefundSender = (env: Env, to: string, amountAtomic: bigint) => Promise<string>;

export type RefundInput = {
  env: Env;
  payer: string;
  paidAtomic: bigint;
  upstreamCostAtomic: bigint;
  requestId: string;
  /** Owner refunds are tagged so they reduce owner revenue instead of revenue. */
  owner: boolean;
  /** Row from reserveRefund, rewritten (or removed) with the outcome. */
  pendingId?: number;
};

const withOwner = (owner: boolean, note: string) => (owner ? `${OWNER_PAYMENT_NOTE}; ${note}` : note);

/**
 * Records the worst-case refund (paid minus the fee) before the upstream call, so a crash before
 * settleRefund leaves a visible `refund_pending` row. Such rows are not published to HCS.
 */
export function reserveRefund(db: Db, r: Omit<RefundInput, "upstreamCostAtomic" | "pendingId">): number | undefined {
  const worst = refundAtomic(r.paidAtomic, 0n, REFUND_FEE_ATOMIC);
  if (worst === 0n) return undefined;
  const amount = formatUsdc(-worst);
  return insertEntry(db, {
    env: r.env,
    kind: "refund",
    chain: "hedera",
    asset: "USDC",
    amount,
    usdValue: Number(amount),
    counterparty: r.payer,
    requestId: r.requestId,
    linkStatus: "pending",
    note: withOwner(r.owner, REFUND_PENDING_NOTE),
  });
}

export type RefundOutcome = { chargeAtomic: bigint; refundAtomic: bigint; txId?: string; owed?: boolean };

// Never throws: a failed transfer is recorded as owed.
export async function settleRefund(db: Db, send: RefundSender, r: RefundInput): Promise<RefundOutcome> {
  const chargeAtomic = markupAtomic(r.upstreamCostAtomic);
  const refund = refundAtomic(r.paidAtomic, chargeAtomic, REFUND_FEE_ATOMIC);
  if (refund === 0n) {
    if (r.pendingId !== undefined) deleteEntry(db, r.pendingId);
    return { chargeAtomic, refundAtomic: 0n };
  }
  const write = (e: LedgerEntryInput) => (r.pendingId !== undefined ? updateEntry(db, r.pendingId, e) : insertEntry(db, e));
  const amount = formatUsdc(-refund);
  const base = {
    env: r.env,
    kind: "refund" as const,
    chain: "hedera",
    asset: "USDC",
    amount,
    usdValue: Number(amount),
    counterparty: r.payer,
    requestId: r.requestId,
  };
  const ownerNote = r.owner ? OWNER_PAYMENT_NOTE : undefined;
  try {
    const txId = await send(r.env, r.payer, refund);
    write({ ...base, txId, explorerUrl: hashscanTx(r.env, txId), note: ownerNote });
    return { chargeAtomic, refundAtomic: refund, txId };
  } catch (err) {
    console.error(
      `[refund] ${r.env} request=${r.requestId} to=${r.payer} amount=${refund} failed: ${err instanceof Error ? err.message : "unknown error"}`,
    );
    const txId = (err as { txId?: unknown } | null)?.txId;
    try {
      write({
        ...base,
        txId: typeof txId === "string" ? txId : undefined,
        linkStatus: "pending",
        note: withOwner(r.owner, REFUND_OWED_NOTE),
      });
    } catch (dbErr) {
      console.error(`[refund] recording owed refund failed: ${dbErr instanceof Error ? dbErr.message : "unknown error"}`);
    }
    return { chargeAtomic, refundAtomic: refund, owed: true };
  }
}

export type UpstreamCost = {
  env: Env;
  requestId: string;
  provider: string;
  model: string;
  costAtomic: bigint;
  payTo: string;
  /** Base transaction hash, when the upstream reported its settlement. */
  transaction?: string;
};

export function recordUpstreamCost(db: Db, c: UpstreamCost): number {
  const amount = formatUsdc(-c.costAtomic);
  return insertEntry(db, {
    env: c.env,
    kind: "upstream_cost",
    chain: "base",
    asset: "USDC",
    amount,
    usdValue: Number(amount),
    counterparty: c.payTo,
    txId: c.transaction,
    explorerUrl: c.transaction ? basescanTx(c.transaction) : undefined,
    linkStatus: c.transaction ? "linked" : "pending",
    requestId: c.requestId,
    note: `${c.provider} ${c.model}`,
  });
}

type Submittable<C> = {
  transactionId: { toString(): string } | null;
  execute(client: C): Promise<{ transactionId: { toString(): string }; getReceipt(client: C): Promise<unknown> }>;
};

/**
 * Executes a frozen transaction and returns the id of the transaction that reached consensus.
 * getReceipt can resubmit under a new transaction id (THROTTLED_AT_CONSENSUS), so the id is read from
 * the response after the receipt. Errors carry the latest known id as `txId`.
 */
export async function executeTransfer<C>(tx: Submittable<C>, client: C): Promise<string> {
  let latest = tx.transactionId?.toString();
  try {
    const sent = await tx.execute(client);
    latest = sent.transactionId.toString();
    try {
      await sent.getReceipt(client);
    } finally {
      latest = sent.transactionId.toString();
    }
    return latest;
  } catch (err) {
    throw Object.assign(err instanceof Error ? err : new Error(String(err)), { txId: latest });
  }
}

/** USDC transfers from the network's payTo account; one Hedera client per network, created on first use. */
export function createRefundSender(cfg: Pick<Config, "hedera" | "agentKey">): { send: RefundSender; close: () => void } {
  const clients = new Map<Env, Client>();
  const send: RefundSender = async (env, to, amountAtomic) => {
    const from = cfg.hedera[env]?.account;
    if (!from) throw new Error(`no hedera account for ${env}`);
    if (!/^\d+\.\d+\.\d+$/.test(to)) throw new Error(`refund recipient is not a Hedera account id: ${to}`);
    let client = clients.get(env);
    if (!client) {
      client = hederaClient(env, from, cfg.agentKey);
      clients.set(env, client);
    }
    const amount = Number(amountAtomic);
    const tx = new TransferTransaction()
      .addTokenTransfer(USDC_ID[env], AccountId.fromString(from), -amount)
      .addTokenTransfer(USDC_ID[env], AccountId.fromString(to), amount)
      .freezeWith(client);
    return executeTransfer(tx, client);
  };
  return { send, close: () => clients.forEach((c) => c.close()) };
}

export async function sendRefund(
  cfg: Pick<Config, "hedera" | "agentKey">,
  env: Env,
  to: string,
  amountAtomic: bigint,
): Promise<string> {
  const sender = createRefundSender(cfg);
  try {
    return await sender.send(env, to, amountAtomic);
  } finally {
    sender.close();
  }
}
