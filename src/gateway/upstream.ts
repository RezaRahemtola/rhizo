import type { Config } from "../config.js";
import type { ModelSpec } from "./models.js";
import type { ChatBody } from "./pricing.js";

export type UpstreamResult = { status: number; json: any };

export type CallUpstreamOpts = { timeoutMs: number; fetchImpl?: typeof fetch };

export type UpstreamFn = (model: ModelSpec, body: ChatBody, opts: CallUpstreamOpts) => Promise<UpstreamResult>;

export const UPSTREAM_TIMEOUT_MS = 120_000;

// Rejects with a TimeoutError DOMException when the deadline passes.
export async function callUpstream(
  cfg: Pick<Config, "blockrunApiBase">,
  model: ModelSpec,
  body: ChatBody,
  opts: CallUpstreamOpts,
): Promise<UpstreamResult> {
  const doFetch = opts.fetchImpl ?? fetch;
  const res = await doFetch(`${cfg.blockrunApiBase}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...body, model: model.upstreamId }),
    signal: AbortSignal.timeout(opts.timeoutMs),
  });
  const text = await res.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    // A 2xx with an unparseable body stays undefined so the caller can refuse to settle.
    json = res.ok ? undefined : { error: { message: text.slice(0, 500), type: "upstream_error" } };
  }
  return { status: res.status, json };
}
