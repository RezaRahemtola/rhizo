import { x402Client } from "@x402/core/client";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { wrapFetchWithPayment } from "@x402/fetch";
import type { Config } from "../config.js";
import { baseAccount } from "./wallet.js";

export type Payment = { amountAtomic: bigint; transaction?: string };

export type PaidFetch = typeof fetch & {
  /** Returns the latest settled payment since the previous call and clears it. */
  takePayment(): Payment | undefined;
};

// Only `exact` (EIP-3009) is registered: it needs no ETH, while `upto` needs a Permit2 approval transaction.
export function paidFetch(cfg: Pick<Config, "agentKey" | "baseRpcUrl">): PaidFetch {
  const { account } = baseAccount(cfg);
  let last: Payment | undefined;
  const client = new x402Client()
    .register("eip155:*", new ExactEvmScheme(account, { rpcUrl: cfg.baseRpcUrl }))
    .onPaymentResponse(async ({ requirements, settleResponse }) => {
      if (settleResponse && !settleResponse.success) return;
      last = {
        amountAtomic: BigInt(settleResponse?.amount ?? requirements.amount),
        transaction: settleResponse?.transaction || undefined,
      };
    });
  const pay = wrapFetchWithPayment(fetch, client) as PaidFetch;
  pay.takePayment = () => {
    const p = last;
    last = undefined;
    return p;
  };
  return pay;
}
