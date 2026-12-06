import type { Config } from "../config.js";
import { findModel, kindOf } from "../gateway/models.js";
import { usageCostAtomic, type ChatBody } from "../gateway/pricing.js";
import { callUpstream, probeUpstreamPrice, UPSTREAM_TIMEOUT_MS, type UpstreamResult } from "../gateway/upstream.js";
import { signedPaymentOf } from "../base/x402client.js";
import type { CompleteFn, InferenceSpend } from "./llm.js";
import { log } from "../log.js";

type Cfg = Pick<Config, "blockrunApiBase" | "libertaiApiBase" | "agentKey" | "baseRpcUrl">;

export type GatewayInferenceDeps = {
  /** Refuses a model whose upstream takes payment. */
  freeOnly?: boolean;
  /** Runs with the probed payment ceiling before a paid call; throwing refuses the call before any payment. */
  beforePay?: (ceilingAtomic: bigint) => Promise<void>;
  probe?: typeof probeUpstreamPrice;
  call?: typeof callUpstream;
};

const ok = (status: number) => status >= 200 && status < 300;

// The upstream's settled amount when reported, else the authorization for `exact`, else the usage cost for `upto`.
function spendOf(out: UpstreamResult, model: NonNullable<ReturnType<typeof findModel>>, ceiling: bigint): InferenceSpend | undefined {
  const p = out.payment;
  if (!p) return ok(out.status) ? { costAtomic: ceiling } : undefined;
  if (p.settledAtomic !== undefined) return { costAtomic: p.settledAtomic, tx: p.transaction, payTo: p.payTo };
  if (!ok(out.status)) return undefined;
  if (p.scheme === "exact") return { costAtomic: p.authorizedAtomic, payTo: p.payTo };
  return { costAtomic: usageCostAtomic(out.json?.usage ?? {}, model, p.authorizedAtomic), payTo: p.payTo };
}

/**
 * The agent's own inference, routed in-process to the gateway's upstreams. No x402 payment to Rhizo itself and
 * no sale row: the only ledger effect is a paid upstream's cost on Base, recorded by `decide`. Free models cost nothing.
 */
export function gatewayInference(cfg: Cfg, modelId: string, deps: GatewayInferenceDeps = {}): CompleteFn {
  const model = findModel(modelId, "mainnet");
  if (!model || kindOf(model) !== "chat") throw new Error(`agent model ${modelId} is not a mainnet chat model`);
  if (model.delisted) log.warn(`[inference] agent model ${modelId} is delisted by its upstream`);
  if (!model.supportedParameters.includes("tools")) throw new Error(`agent model ${modelId} does not support tool calling`);
  if (deps.freeOnly && model.billing !== "flat") throw new Error(`agent model ${modelId} is paid; only a free model may reason here`);
  const probe = deps.probe ?? probeUpstreamPrice;
  const call = deps.call ?? callUpstream;
  return async (body: ChatBody) => {
    const max_tokens = Math.min(body.max_tokens ?? 1024, model.maxOutput);
    const req: ChatBody = { ...body, model: model.id, max_tokens };
    // Free upstream: no payment, so no spend and no cost row.
    if (model.billing === "flat") {
      const out = await call(cfg, model, req, { timeoutMs: UPSTREAM_TIMEOUT_MS });
      return { status: out.status, json: out.json, retryAfterSec: out.retryAfterSec };
    }
    const ceiling = await probe(cfg, model, req);
    await deps.beforePay?.(ceiling);
    let out: UpstreamResult;
    try {
      out = await call(cfg, model, req, { timeoutMs: UPSTREAM_TIMEOUT_MS, maxPaymentAtomic: ceiling });
    } catch (err) {
      const signed = signedPaymentOf(err);
      if (signed) Object.assign(err as object, { spend: { costAtomic: signed.authorizedAtomic, payTo: signed.payTo } });
      throw err;
    }
    return { status: out.status, json: out.json, spend: spendOf(out, model, ceiling), retryAfterSec: out.retryAfterSec };
  };
}
