import { AccountId, Client, Hbar, TransferTransaction } from "@hiero-ledger/sdk";
import type { Config, Env } from "../config.js";
import { hederaClient } from "../hcs/client.js";
import { USDC_ID, type PaidAsset } from "./x402.js";

/**
 * Returns the transaction id. Errors thrown after the transaction id was fixed carry it as `txId`:
 * the transfer may still have gone through, so a retry must check that receipt first.
 */
export type RefundSender = (env: Env, to: string, amountAtomic: bigint, asset?: PaidAsset) => Promise<string>;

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

/**
 * USDC (atomic) or HBAR (tinybars) transfers from the network's payTo account; one Hedera client per
 * network, created on first use.
 */
export function createRefundSender(cfg: Pick<Config, "hedera" | "agentKey">): { send: RefundSender; close: () => void } {
  const clients = new Map<Env, Client>();
  const send: RefundSender = async (env, to, amountAtomic, asset = "USDC") => {
    const from = cfg.hedera[env]?.account;
    if (!from) throw new Error(`no hedera account for ${env}`);
    if (!/^\d+\.\d+\.\d+$/.test(to)) throw new Error(`refund recipient is not a Hedera account id: ${to}`);
    let client = clients.get(env);
    if (!client) {
      client = hederaClient(env, from, cfg.agentKey);
      clients.set(env, client);
    }
    if (amountAtomic <= 0n) throw new Error(`refund amount must be positive: ${amountAtomic}`);
    const amount = Number(amountAtomic);
    const tx =
      asset === "HBAR"
        ? new TransferTransaction()
            .addHbarTransfer(AccountId.fromString(from), Hbar.fromTinybars((-amountAtomic).toString()))
            .addHbarTransfer(AccountId.fromString(to), Hbar.fromTinybars(amountAtomic.toString()))
        : new TransferTransaction()
            .addTokenTransfer(USDC_ID[env], AccountId.fromString(from), -amount)
            .addTokenTransfer(USDC_ID[env], AccountId.fromString(to), amount);
    return executeTransfer(tx.freezeWith(client), client);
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
