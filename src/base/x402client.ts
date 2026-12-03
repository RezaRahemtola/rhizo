import { x402Client } from "@x402/core/client";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { wrapFetchWithPayment } from "@x402/fetch";
import type { Config } from "../config.js";
import { baseAccount } from "./wallet.js";

export type Payment = { amountAtomic: bigint; transaction?: string };

export type PaidFetch = typeof fetch & {
  /** Returns the payment settled by the latest call and clears it. */
  takePayment(): Payment | undefined;
};

export const BASE_NETWORK = "eip155:8453";
export const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

// Only `exact` (EIP-3009) is registered: it needs no ETH, while `upto` needs a Permit2 approval transaction.
// The policy pins payments to Base USDC; any other 402 is refused before anything is signed.
export function paidFetch(cfg: Pick<Config, "agentKey" | "baseRpcUrl">): PaidFetch {
  const { account } = baseAccount(cfg);
  let last: Payment | undefined;

  const client = new x402Client()
    .register("eip155:*", new ExactEvmScheme(account, { rpcUrl: cfg.baseRpcUrl }))
    .registerPolicy((_v, reqs) => {
      const ok = reqs.filter((r) => r.network === BASE_NETWORK && r.asset.toLowerCase() === BASE_USDC.toLowerCase());
      if (ok.length === 0) throw new Error(`payment refused: no requirement on ${BASE_NETWORK} USDC`);
      return ok;
    })
    .onPaymentResponse(async ({ requirements, settleResponse }) => {
      if (settleResponse && !settleResponse.success) return;
      last = {
        amountAtomic: BigInt(settleResponse?.amount ?? requirements.amount),
        transaction: settleResponse?.transaction || undefined,
      };
    });

  const wrapped = wrapFetchWithPayment(fetch, client);
  const pay = (async (input, init) => {
    last = undefined;
    return wrapped(input, init);
  }) as PaidFetch;
  pay.takePayment = () => {
    const p = last;
    last = undefined;
    return p;
  };
  return pay;
}
