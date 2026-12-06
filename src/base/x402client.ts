import { x402Client } from "@x402/core/client";
import type { PaymentRequirements } from "@x402/core/types";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { UptoEvmScheme } from "@x402/evm/upto/client";
import { wrapFetchWithPayment } from "@x402/fetch";
import type { Config } from "../config.js";
import { baseAccount } from "./wallet.js";

/** `payTo` is the recipient of the accepted requirement. */
export type Payment = { amountAtomic: bigint; transaction?: string; payTo?: string };

export type PaidFetch = typeof fetch & {
  /** Returns the payment settled by the latest call and clears it. */
  takePayment(): Payment | undefined;
  /** Recipient of the payment signed by the latest call, settled or not. */
  signedPayTo(): string | undefined;
};

export type PayScheme = "exact" | "upto";

/** A payment signed for one upstream call. */
export type UpstreamPayment = {
  scheme: PayScheme;
  /** Most the signed authorization lets the upstream take. */
  authorizedAtomic: bigint;
  /** Present only when the upstream answered with a successful PAYMENT-RESPONSE. */
  settledAtomic?: bigint;
  transaction?: string;
  payTo: string;
};

export class PriceCeilingError extends Error {
  constructor(
    readonly askedAtomic: bigint,
    readonly maxAtomic: bigint,
  ) {
    super(`upstream asked ${askedAtomic} atomic USDC, ceiling is ${maxAtomic}`);
    this.name = "PriceCeilingError";
  }
}

/** Set on errors thrown after a payment was signed: the upstream may have taken up to this amount. */
export type SignedPayment = { scheme: PayScheme; authorizedAtomic: bigint; payTo: string };

export function signedPaymentOf(err: unknown): SignedPayment | undefined {
  return (err as { signedPayment?: SignedPayment } | null)?.signedPayment;
}

export const BASE_NETWORK = "eip155:8453";
export const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

type Cfg = Pick<Config, "agentKey" | "baseRpcUrl">;

function onBaseUsdc(reqs: PaymentRequirements[], schemes: readonly PayScheme[]): PaymentRequirements[] {
  const ok = reqs.filter(
    (r) =>
      r.network === BASE_NETWORK &&
      r.asset.toLowerCase() === BASE_USDC.toLowerCase() &&
      (schemes as readonly string[]).includes(r.scheme),
  );
  if (ok.length === 0) throw new Error(`payment refused: no ${schemes.join("/")} requirement on ${BASE_NETWORK} USDC`);
  return ok;
}

// The policy pins payments to Base USDC; any other 402 is refused before anything is signed.
// `upto` signs a Permit2 transfer: the agent's USDC must be approved to Permit2 once
// (scripts/approve-permit2.ts).
function baseClient(cfg: Cfg, schemes: readonly PayScheme[]): x402Client {
  const { account } = baseAccount(cfg);
  const client = new x402Client();
  if (schemes.includes("exact")) client.register("eip155:*", new ExactEvmScheme(account, { rpcUrl: cfg.baseRpcUrl }));
  if (schemes.includes("upto")) client.register("eip155:*", new UptoEvmScheme(account, { rpcUrl: cfg.baseRpcUrl }));
  return client.registerPolicy((_v, reqs) => onBaseUsdc(reqs, schemes));
}

// Only `exact` (EIP-3009) is offered here: it needs no prior approval.
export function paidFetch(cfg: Cfg, opts: { maxAtomic?: bigint } = {}): PaidFetch {
  let last: Payment | undefined;
  let signedPayTo: string | undefined;
  let overCeiling: bigint | undefined;
  const client = baseClient(cfg, ["exact"])
    .onAfterPaymentCreation(async ({ selectedRequirements: r }) => {
      signedPayTo = r.payTo;
    })
    .onPaymentResponse(async ({ requirements, settleResponse }) => {
      if (settleResponse && !settleResponse.success) return;
      last = {
        amountAtomic: BigInt(settleResponse?.amount ?? requirements.amount),
        transaction: settleResponse?.transaction || undefined,
        payTo: requirements.payTo,
      };
    });
  const max = opts.maxAtomic;
  if (max !== undefined) {
    // The library caps each payment at $1 by default; under an explicit ceiling this policy is the only cap.
    client.setSpendControls({ maxAmountPerPayment: false }).registerPolicy((_v, reqs) => {
      const within = reqs.filter((r) => BigInt(r.amount) <= max);
      if (within.length === 0) overCeiling = reqs.reduce((m, r) => (BigInt(r.amount) < m ? BigInt(r.amount) : m), BigInt(reqs[0]!.amount));
      return within;
    });
  }

  const wrapped = wrapFetchWithPayment(fetch, client);
  const pay = (async (input, init) => {
    last = undefined;
    signedPayTo = undefined;
    overCeiling = undefined;
    try {
      return await wrapped(input, init);
    } catch (err) {
      if (overCeiling !== undefined) throw new PriceCeilingError(overCeiling, max!);
      throw err;
    }
  }) as PaidFetch;
  pay.takePayment = () => {
    const p = last;
    last = undefined;
    return p;
  };
  pay.signedPayTo = () => signedPayTo;
  return pay;
}

export type PaidRequestOpts = {
  /** Requirements above this amount are refused with a PriceCeilingError, before signing. */
  maxAtomic: bigint;
  schemes: readonly PayScheme[];
  fetchImpl?: typeof fetch;
};

const min = (a: bigint, b: bigint) => (a < b ? a : b);

// One client per call, so concurrent calls never share payment state.
export async function paidRequest(
  cfg: Cfg,
  url: string,
  init: RequestInit,
  opts: PaidRequestOpts,
): Promise<{ response: Response; payment?: UpstreamPayment }> {
  let payment: UpstreamPayment | undefined;
  let signed: SignedPayment | undefined;
  let overCeiling: bigint | undefined;
  // The library caps each payment at $1 by default; opts.maxAtomic, enforced by the policy below, is the only cap.
  const client = baseClient(cfg, opts.schemes)
    .setSpendControls({ maxAmountPerPayment: false })
    .registerPolicy((_v, reqs) => {
      const within = reqs.filter((r) => BigInt(r.amount) <= opts.maxAtomic);
      if (within.length === 0) overCeiling = reqs.reduce((m, r) => (BigInt(r.amount) < m ? BigInt(r.amount) : m), BigInt(reqs[0]!.amount));
      // Prefer `upto`: it is charged for what is used rather than the full authorization.
      const upto = within.filter((r) => r.scheme === "upto");
      return upto.length > 0 ? upto : within;
    })
    .onAfterPaymentCreation(async ({ selectedRequirements: r }) => {
      signed = { scheme: r.scheme as PayScheme, authorizedAtomic: BigInt(r.amount), payTo: r.payTo };
    })
    .onPaymentResponse(async ({ requirements, settleResponse }) => {
      if (settleResponse && !settleResponse.success) return;
      payment = {
        scheme: requirements.scheme as PayScheme,
        authorizedAtomic: BigInt(requirements.amount),
        payTo: requirements.payTo,
        ...(settleResponse
          ? {
              settledAtomic: min(BigInt(settleResponse.amount ?? requirements.amount), BigInt(requirements.amount)),
              transaction: settleResponse.transaction || undefined,
            }
          : {}),
      };
    });
  try {
    const response = await wrapFetchWithPayment(opts.fetchImpl ?? fetch, client)(url, init);
    return { response, payment };
  } catch (err) {
    if (overCeiling !== undefined) throw new PriceCeilingError(overCeiling, opts.maxAtomic);
    if (signed && err && typeof err === "object") Object.assign(err, { signedPayment: signed });
    throw err;
  }
}
