import { x402Client } from "@x402/core/client";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { wrapFetchWithPayment } from "@x402/fetch";
import type { Config } from "../config.js";
import type { Db } from "../db/index.js";
import { baseAccount } from "./wallet.js";

export type Payment = { amountAtomic: bigint; transaction?: string };

export type PaidFetch = typeof fetch & {
  /** Returns the payment settled by the latest call and clears it. */
  takePayment(): Payment | undefined;
};

export type PaidFetchConfig = Pick<
  Config,
  "agentKey" | "baseRpcUrl" | "maxPaymentUsd" | "dailyBaseBudgetUsd" | "basePayToAllowlist"
>;

export const BASE_NETWORK = "eip155:8453";
export const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

const usdToAtomic = (usd: number) => BigInt(Math.round(usd * 1e6));
const utcDay = (d = new Date()) => d.toISOString().slice(0, 10);

// Spend of the current UTC day: seeded from the ledger on first use each day, then tracked in memory.
function dailySpend(db: Db | undefined) {
  let day = "";
  let spent = 0n;
  const roll = () => {
    const today = utcDay();
    if (day === today) return;
    day = today;
    spent = 0n;
    if (db) {
      const r = db
        .prepare(
          `SELECT COALESCE(SUM(ABS(usd_value)), 0) AS v FROM ledger_entries
           WHERE chain = 'base' AND kind IN ('agent_inference_cost','upstream_cost') AND ts >= ?`,
        )
        .get(`${today}T00:00:00.000Z`) as { v: number };
      spent = usdToAtomic(r.v);
    }
  };
  return {
    get: () => (roll(), spent),
    add: (n: bigint) => {
      roll();
      spent += n;
    },
  };
}

// Only `exact` (EIP-3009) is registered: it needs no ETH, while `upto` needs a Permit2 approval transaction.
// The policy is the spending guard: any 402 outside Base USDC, over the per-payment cap, to a non-allowed
// recipient, or past the daily budget is refused before anything is signed.
export function paidFetch(cfg: PaidFetchConfig, db?: Db): PaidFetch {
  const { account } = baseAccount(cfg);
  const maxPayment = usdToAtomic(cfg.maxPaymentUsd);
  const budget = usdToAtomic(cfg.dailyBaseBudgetUsd);
  const spend = dailySpend(db);
  const allow = cfg.basePayToAllowlist.map((a) => a.toLowerCase());
  let last: Payment | undefined;

  const client = new x402Client()
    .register("eip155:*", new ExactEvmScheme(account, { rpcUrl: cfg.baseRpcUrl }))
    .registerPolicy((_v, reqs) => {
      const ok = reqs.filter(
        (r) =>
          r.network === BASE_NETWORK &&
          r.asset.toLowerCase() === BASE_USDC.toLowerCase() &&
          BigInt(r.amount) <= maxPayment &&
          (allow.length === 0 || allow.includes(r.payTo.toLowerCase())),
      );
      if (ok.length === 0) {
        throw new Error(
          `payment refused: no requirement on ${BASE_NETWORK} USDC within ${cfg.maxPaymentUsd} USD${allow.length ? " to an allowed recipient" : ""}`,
        );
      }
      const within = ok.filter((r) => spend.get() + BigInt(r.amount) <= budget);
      if (within.length === 0) {
        throw new Error(`payment refused: daily Base budget of ${cfg.dailyBaseBudgetUsd} USD exceeded`);
      }
      return within;
    })
    .onPaymentResponse(async ({ requirements, settleResponse }) => {
      if (settleResponse && !settleResponse.success) return;
      const amountAtomic = BigInt(settleResponse?.amount ?? requirements.amount);
      spend.add(amountAtomic);
      last = { amountAtomic, transaction: settleResponse?.transaction || undefined };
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
