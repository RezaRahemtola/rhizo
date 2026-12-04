import { decodePaymentRequiredHeader } from "@x402/core/http";
import type { PaymentRequired } from "@x402/core/types";
import { BASE_NETWORK, BASE_USDC, paidRequest, type UpstreamPayment } from "../base/x402client.js";
import type { Config } from "../config.js";
import type { ModelSpec } from "./models.js";
import type { ChatBody } from "./pricing.js";

export type UpstreamResult = { status: number; json: any; payment?: UpstreamPayment };

export type CallUpstreamOpts = {
  timeoutMs: number;
  fetchImpl?: typeof fetch;
  /** Required for metered models: the most the upstream may be paid. */
  maxPaymentAtomic?: bigint;
};

export type UpstreamFn = (model: ModelSpec, body: ChatBody, opts: CallUpstreamOpts) => Promise<UpstreamResult>;

export const UPSTREAM_TIMEOUT_MS = 120_000;
export const PROBE_TIMEOUT_MS = 15_000;

type UpstreamCfg = Pick<Config, "blockrunApiBase" | "libertaiApiBase">;

// The probe and the paid call must send byte-identical bodies: the upstream's 402 amount depends on it.
export function upstreamRequest(cfg: UpstreamCfg, model: ModelSpec, body: ChatBody): { url: string; body: string } {
  const base = model.upstream === "libertai" ? cfg.libertaiApiBase : cfg.blockrunApiBase;
  return { url: `${base}/v1/chat/completions`, body: JSON.stringify({ ...body, model: model.upstreamId }) };
}

// paidRequest prefers `upto` when offered; the probe must pick the same offer.
const PAID_SCHEMES = ["upto", "exact"] as const;

/** The most the upstream would take for this body, read from its unpaid 402. */
export async function probeUpstreamPrice(
  cfg: UpstreamCfg,
  model: ModelSpec,
  body: ChatBody,
  fetchImpl: typeof fetch = fetch,
): Promise<bigint> {
  const req = upstreamRequest(cfg, model, body);
  const res = await fetchImpl(req.url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: req.body,
    signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
  });
  const text = await res.text();
  if (res.status !== 402) throw new Error(`probe expected 402, got ${res.status}`);
  const header = res.headers.get("PAYMENT-REQUIRED");
  const required: PaymentRequired = header ? decodePaymentRequiredHeader(header) : JSON.parse(text);
  const onBase = (required.accepts ?? []).filter(
    (a) => a.network === BASE_NETWORK && a.asset.toLowerCase() === BASE_USDC.toLowerCase(),
  );
  const offer = PAID_SCHEMES.map((s) => onBase.find((a) => a.scheme === s)).find((a) => a !== undefined);
  if (!offer) throw new Error(`probe found no ${PAID_SCHEMES.join("/")} offer on ${BASE_NETWORK} USDC`);
  return BigInt(offer.amount);
}

function parse(text: string, ok: boolean): any {
  try {
    return JSON.parse(text);
  } catch {
    // A 2xx with an unparseable body stays undefined so the caller can refuse to settle.
    return ok ? undefined : { error: { message: text.slice(0, 500), type: "upstream_error" } };
  }
}

// Rejects with a TimeoutError DOMException when the deadline passes, and with a PriceCeilingError
// when a metered upstream asks more than `maxPaymentAtomic`.
export async function callUpstream(
  cfg: Pick<Config, "blockrunApiBase" | "libertaiApiBase" | "agentKey" | "baseRpcUrl">,
  model: ModelSpec,
  body: ChatBody,
  opts: CallUpstreamOpts,
): Promise<UpstreamResult> {
  const req = upstreamRequest(cfg, model, body);
  const init: RequestInit = {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: req.body,
    signal: AbortSignal.timeout(opts.timeoutMs),
  };
  if (model.billing === "flat") {
    const res = await (opts.fetchImpl ?? fetch)(req.url, init);
    return { status: res.status, json: parse(await res.text(), res.ok) };
  }
  if (opts.maxPaymentAtomic === undefined) throw new Error(`metered model ${model.id} needs a payment ceiling`);
  const { response, payment } = await paidRequest(cfg, req.url, init, {
    maxAtomic: opts.maxPaymentAtomic,
    schemes: PAID_SCHEMES,
    fetchImpl: opts.fetchImpl,
  });
  return { status: response.status, json: parse(await response.text(), response.ok), payment };
}
