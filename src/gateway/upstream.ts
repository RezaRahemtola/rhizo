import { decodePaymentRequiredHeader, decodePaymentResponseHeader } from "@x402/core/http";
import type { PaymentRequired } from "@x402/core/types";
import { BASE_NETWORK, BASE_USDC, paidRequest, type UpstreamPayment } from "../base/x402client.js";
import type { Config } from "../config.js";
import { upstreamImageBody, type ImageBody } from "./images.js";
import { kindOf, ROUTE_OF, type ModelSpec } from "./models.js";
import type { ChatBody, GatewayBody } from "./pricing.js";
import { upstreamSpeechBody, type SpeechBody } from "./speech.js";

/** `audio` is set instead of `json` when a 2xx speech answer is not JSON. */
export type UpstreamResult = {
  status: number;
  json: any;
  payment?: UpstreamPayment;
  audio?: { bytes: Uint8Array; contentType: string | null };
  /** The upstream's Retry-After in whole seconds, set on a 429 that carries one. */
  retryAfterSec?: number;
};

export type CallUpstreamOpts = {
  timeoutMs: number;
  fetchImpl?: typeof fetch;
  /** Required for metered models: the most the upstream may be paid. */
  maxPaymentAtomic?: bigint;
  /** Interval between polls of an async image or speech job. */
  pollMs?: number;
};

export type UpstreamFn = (model: ModelSpec, body: GatewayBody, opts: CallUpstreamOpts) => Promise<UpstreamResult>;

export const UPSTREAM_TIMEOUT_MS = 120_000;
/** Slow image models run for minutes upstream. */
export const IMAGE_TIMEOUT_MS = 300_000;
export const IMAGE_POLL_MS = 3_000;
/** Seed Audio renders up to 120 s of audio. */
export const SPEECH_TIMEOUT_MS = 180_000;
export const PROBE_TIMEOUT_MS = 15_000;

type UpstreamCfg = Pick<Config, "blockrunApiBase" | "libertaiApiBase">;

// The probe and the paid call must send byte-identical bodies: the upstream's 402 amount depends on it.
export function upstreamRequest(cfg: UpstreamCfg, model: ModelSpec, body: GatewayBody): { url: string; body: string } {
  const base = model.upstream === "libertai" ? cfg.libertaiApiBase : cfg.blockrunApiBase;
  const url = `${base}${ROUTE_OF[kindOf(model)]}`;
  if (kindOf(model) === "image") return { url, body: JSON.stringify(upstreamImageBody(model, body as ImageBody)) };
  if (kindOf(model) === "speech") return { url, body: JSON.stringify(upstreamSpeechBody(model, body as SpeechBody)) };
  return { url, body: JSON.stringify({ ...(body as ChatBody), model: model.upstreamId }) };
}

// paidRequest prefers `upto` when offered; the probe must pick the same offer. Image and speech
// calls pay `exact` only: an `upto` charge has no usage to be checked against.
const CHAT_SCHEMES = ["upto", "exact"] as const;
const MEDIA_SCHEMES = ["exact"] as const;
const schemesFor = (model: ModelSpec) => (kindOf(model) === "chat" ? CHAT_SCHEMES : MEDIA_SCHEMES);

/** The most the upstream would take for this body, read from its unpaid 402. */
export async function probeUpstreamPrice(
  cfg: UpstreamCfg,
  model: ModelSpec,
  body: GatewayBody,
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
  const schemes = schemesFor(model);
  const offer = schemes.map((s) => onBase.find((a) => a.scheme === s)).find((a) => a !== undefined);
  if (!offer) throw new Error(`probe found no ${schemes.join("/")} offer on ${BASE_NETWORK} USDC`);
  return BigInt(offer.amount);
}

/** Retry-After as whole seconds, from delta-seconds or an HTTP date; undefined when absent or unusable. */
export function retryAfterSeconds(value: string | null | undefined, now = Date.now()): number | undefined {
  if (!value?.trim()) return undefined;
  const secs = /^\d+$/.test(value.trim()) ? Number(value) : Math.ceil((Date.parse(value) - now) / 1000);
  return Number.isFinite(secs) && secs >= 0 ? secs : undefined;
}

const retryAfterOf = (res: Response) => {
  const retryAfterSec = res.status === 429 ? retryAfterSeconds(res.headers.get("retry-after")) : undefined;
  return retryAfterSec === undefined ? {} : { retryAfterSec };
};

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
  body: GatewayBody,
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
    return { status: res.status, json: parse(await res.text(), res.ok), ...retryAfterOf(res) };
  }
  if (opts.maxPaymentAtomic === undefined) throw new Error(`metered model ${model.id} needs a payment ceiling`);
  const fetchImpl = opts.fetchImpl ?? fetch;
  // The signed payment header of the paid retry, reused to poll an async job.
  let paymentHeaders: Record<string, string> | undefined;
  const capturing: typeof fetch = async (input, reqInit) => {
    const headers = new Headers(input instanceof Request ? input.headers : reqInit?.headers);
    const signature = headers.get("payment-signature") ?? headers.get("x-payment");
    if (signature) paymentHeaders = { "payment-signature": signature, "x-payment": signature };
    return fetchImpl(input, reqInit);
  };
  const { response, payment } = await paidRequest(cfg, req.url, init, {
    maxAtomic: opts.maxPaymentAtomic,
    schemes: schemesFor(model),
    fetchImpl: capturing,
  });
  const contentType = response.headers.get("content-type");
  if (kindOf(model) === "speech" && response.ok && response.status !== 202 && !/json/i.test(contentType ?? "")) {
    return { status: response.status, json: undefined, payment, audio: { bytes: new Uint8Array(await response.arrayBuffer()), contentType } };
  }
  const json = parse(await response.text(), response.ok);
  if (response.status !== 202 || kindOf(model) === "chat" || !payment) return { status: response.status, json, payment, ...retryAfterOf(response) };
  if (!paymentHeaders) throw Object.assign(new Error("async job without a captured payment header"), { signedPayment: payment });
  return pollImageJob(req.url, json, paymentHeaders, payment, init.signal!, fetchImpl, opts.pollMs ?? IMAGE_POLL_MS);
}

/**
 * Polls a BlockRun async image or speech job (202 with `poll_url`) with the POST's own payment header, which
 * stays valid for the job. The job settles once, on completion. Throws with `signedPayment` set
 * when the job does not complete: it may still settle later.
 */
async function pollImageJob(
  postUrl: string,
  first: any,
  headers: Record<string, string>,
  signed: UpstreamPayment,
  signal: AbortSignal,
  fetchImpl: typeof fetch,
  pollMs: number,
): Promise<UpstreamResult> {
  const signedPayment = { scheme: signed.scheme, authorizedAtomic: signed.authorizedAtomic, payTo: signed.payTo };
  const fail = (message: string, cause?: unknown) => Object.assign(cause instanceof Error ? cause : new Error(message), { signedPayment });
  const pollUrl = typeof first?.poll_url === "string" ? new URL(first.poll_url, postUrl) : undefined;
  if (!pollUrl || pollUrl.origin !== new URL(postUrl).origin) throw fail("async image job without a usable poll_url");
  try {
    for (;;) {
      await new Promise((r) => setTimeout(r, pollMs));
      signal.throwIfAborted();
      const res = await fetchImpl(pollUrl, { headers, signal });
      const json = parse(await res.text(), res.ok);
      if (res.status === 202 || res.status === 429 || res.status >= 500) continue;
      // Only an explicit failure is known to be unbilled; any other answer leaves the job's outcome unknown.
      if (res.ok && json?.status === "failed") return { status: 502, json, payment: signed };
      if (!res.ok || json?.status !== "completed") throw new Error(`image job poll returned ${res.status} ${String(json?.status ?? "")}`);
      const header = res.headers.get("PAYMENT-RESPONSE");
      const settle = header ? decodePaymentResponseHeader(header) : undefined;
      const transaction = settle?.success ? settle.transaction : typeof json?.payment?.tx_hash === "string" ? json.payment.tx_hash : undefined;
      return { status: 200, json, payment: { ...signed, settledAtomic: signed.authorizedAtomic, ...(transaction ? { transaction } : {}) } };
    }
  } catch (err) {
    throw fail("image job polling failed", err);
  }
}
