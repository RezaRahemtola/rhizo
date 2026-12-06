import { getAddress, parseUnits } from "viem";
import { randomUUID } from "node:crypto";
import { decodePaymentResponseHeader, decodePaymentSignatureHeader } from "@x402/core/http";
import express, { type ErrorRequestHandler, type Express, type RequestHandler } from "express";
import type { Config, Env } from "../config.js";
import type { BaseBalanceReader } from "../base/balance.js";
import type { GasByEnv } from "../dashboard/gas.js";
import { corsFor, dashboardRoutes } from "../dashboard/routes.js";
import type { Db } from "../db/index.js";
import {
  hasUnpaidDelivery,
  SaleReplayError,
  unpaidDeliveryNote,
  unpaidDeliveryUsdSince,
  type SaleFinal,
  type SaleStart,
  type UpstreamLoss,
} from "../db/sales.js";
import { HttpError } from "./errors.js";
import { buildAgentCard } from "./agent-card.js";
import { buildLlmsTxt } from "./llms.js";
import { paidFetch, PriceCeilingError, signedPaymentOf, type PaidFetch, type PayScheme } from "../base/x402client.js";
import { imagesOf, normalizeImageBody, toOpenAiImages, type ImageBody } from "./images.js";
import { MODELS, kindOf, servedMatches, toOpenRouterModel, type ModelKind, type ModelSpec } from "./models.js";
import { failureAmounts, freeFallbacks, maxUpstreamFor, normalizeBody, settleAmounts, usageCostAtomic, type ChatBody } from "./pricing.js";
import { audioContentType, audioUrlOf, fetchAudio, inlineAudioOf, normalizeSpeechBody, type SpeechBody } from "./speech.js";
import { catalogQuote, type Quote } from "./quote.js";
import { createRateLimiter } from "./ratelimit.js";
import type { RefundSender } from "./refunds.js";
import { IMAGE_TIMEOUT_MS, SPEECH_TIMEOUT_MS, UPSTREAM_TIMEOUT_MS, type UpstreamFn, type UpstreamResult } from "./upstream.js";
import { refundTinybars } from "./hbar.js";
import { getTeeStatus } from "../tee/state.js";
import {
  CREDIT_NETWORK,
  flowFor,
  modelNetworks,
  hederaPaymentOf,
  isNumericAccountId,
  networksWithAccount,
  signedPayment,
  takeUpfrontSettlement,
  takeVerifiedPayer,
  type CreditLocals,
  type GatewayLocals,
  type SignedPayment,
  type SettledPayment,
  type UpfrontSettlement,
} from "./x402.js";
import { log } from "../log.js";
import { computeRoutes } from "../compute/routes.js";
import { buyCredits, CREDIT_FLOAT_FLOOR_ATOMIC, creditPriceAtomic, CREDITS_PER_USD, paymentOf, parseCreditOrder, USDC_ATOMIC_PER_USD, type CreditBuy } from "../compute/aleph.js";

export const REFUND_TX_HEADER = "X-Rhizo-Refund-Tx";
/** In the paid asset's smallest unit: atomic USDC, or tinybars for HBAR. */
export const REFUND_AMOUNT_HEADER = "X-Rhizo-Refund-Amount";
export const REFUND_ASSET_HEADER = "X-Rhizo-Refund-Asset";
/** Set, with SERVED_MODEL_HEADER, only when another model than the requested free one answered. */
export const REQUESTED_MODEL_HEADER = "x-rhizo-requested-model";
export const SERVED_MODEL_HEADER = "x-rhizo-served-model";

/** Upper bound on one LibertAI credits purchase; past it the purchase counts as failed and the customer is not charged. */
export const CREDIT_TIMEOUT_MS = 60_000;
export { CREDIT_FLOAT_FLOOR_ATOMIC };
/** A purchase's cost counts against the float for this long, beyond the Base balance cache TTL (60 s) that hides it. */
const CREDIT_RECENT_SPEND_MS = 120_000;
/** A signed payment that reached LibertAI is refused for this long, beyond its validity window. */
const CREDIT_USED_PAYMENT_TTL_MS = 10 * 60_000;
const CREDIT_FAILED = "credit purchase failed, you were not charged";
/** Unpaid deliveries booked within CREDIT_LOSS_WINDOW_MS, plus purchases in flight, plus the order, may not exceed this. */
const CREDIT_UNPAID_LIMIT_ATOMIC = 5n * BigInt(USDC_ATOMIC_PER_USD);
const CREDIT_LOSS_WINDOW_MS = 24 * 3600_000;

// Persistence hooks for request rows; omitted in tests that do not need them.
export type RequestRecorder = {
  start: (r: { id: string; env: Env; model: string; provider: string; priceAtomic: bigint }) => void;
  finish: (
    id: string,
    r: { status: "ok" | "upstream_error" | "timeout"; promptTokens?: number; completionTokens?: number; model?: string },
  ) => void;
};

/** The one ledger row of a metered request; see db/sales.ts. */
export type SaleHooks = {
  /** Inserts the pending sale. Throws SaleReplayError on a replayed payment; any other error fails the request closed. */
  begin: (s: Omit<SaleStart, "owner">) => number;
  finalize: (id: number, f: SaleFinal) => void;
};

export type AppDeps = {
  cfg: Config;
  /** Aleph API fetch for the compute routes; defaults to global fetch. */
  fetchAleph?: typeof fetch;
  upstream: UpstreamFn;
  payment: RequestHandler;
  /** Settled authorization-flow payments, once per response, also when the client left before settlement. */
  onSettled: (e: SettledPayment) => void;
  /**
   * A credit purchase Rhizo pays without a sale: LibertAI kept our Base payment without delivering, or delivered
   * and the customer's payment did not settle. Must stay synchronous.
   */
  onCreditLoss?: (e: UpstreamLoss) => void;
  requests?: RequestRecorder;
  /** Prices a validated request; must match the payment middleware's price. Defaults to catalog prices. */
  quote?: Quote;
  /** Required to serve metered models. */
  sales?: SaleHooks;
  /** Sends a refund transfer before the response goes out. */
  sendRefund?: RefundSender;
  /** Reads the settlement of an upfront payment from its PAYMENT-SIGNATURE header. */
  takeSettlement?: (paymentSignature: string | undefined) => UpfrontSettlement | undefined;
  /** Reads the verified payer of a payment from its PAYMENT-SIGNATURE header, for logs. */
  takeVerifiedPayer?: (paymentSignature: string | undefined) => string | undefined;
  /** Metered requests that miss the quote cache (and so may probe the upstream) allowed per client IP per minute. */
  unpaidMeteredPerMinute?: number;
  /** Enables the read-only `/api/*` dashboard routes. Required to sell compute credits (unpaid deliveries are read from it). */
  db?: Db;
  /** Mainnet Hedera fees paid by the agent account, for /api/summary. */
  gas?: GasByEnv;
  baseBalance?: BaseBalanceReader;
  /** Fetches upstream image URLs for `b64_json` answers. */
  fetchImage?: typeof fetch;
  /** Downloads the audio of upstream speech answers that carry a URL. */
  fetchAudio?: typeof fetch;
  /** x402 Base client for one LibertAI credits purchase, refusing any requirement above maxAtomic. Defaults to paidFetch. */
  creditsFetch?: (maxAtomic: bigint) => PaidFetch;
  /** Defaults to CREDIT_TIMEOUT_MS. */
  creditTimeoutMs?: number;
  /**
   * Refills Base USDC (Aave auto-withdraw) to at least `needUsd`, the wallet balance the refused check requires.
   * Awaited, up to `topUpTimeoutMs`, only when an upfront request or a credit order would get a 503 for lack of Base
   * USDC; the balance is then read once more.
   */
  topUpBase?: (o: { needUsd: number }) => Promise<unknown>;
  /** Defaults to TOP_UP_TIMEOUT_MS. */
  topUpTimeoutMs?: number;
};

export const TOP_UP_TIMEOUT_MS = 30_000;
/** Largest upstream payment an unpaid upfront request may ask the Base top-up for: its need comes from the client's body. */
export const TOP_UP_MAX_UPSTREAM_ATOMIC = 5n * BigInt(USDC_ATOMIC_PER_USD);

function openAiError(res: express.Response, status: number, message: string, type: string) {
  res.status(status).json({ error: { message, type } });
}

// The payment middleware has already matched this header against an offered network.
function paidNetwork(header: string | undefined): Env | undefined {
  if (!header) return undefined;
  try {
    const network = decodePaymentSignatureHeader(header).accepted?.network;
    if (network === "hedera:mainnet") return "mainnet";
    if (network === "hedera:testnet") return "testnet";
  } catch {
    // fall through to the caller's default
  }
  return undefined;
}

const ok = (status: number) => status >= 200 && status < 300;

/**
 * Runs `book` once, right after the response's real `end`. Must be installed before the payment middleware: its
 * authorization flow buffers the handler's response, settles, sets PAYMENT-RESPONSE, then calls this `end`, also for a
 * client that already left (whose response emits "close" before settlement and never "finish").
 */
function afterRealEnd(res: express.Response, book: () => void): void {
  const end = res.end;
  let booked = false;
  res.end = function (this: express.Response, ...args: Parameters<typeof end>) {
    try {
      return end.apply(this, args);
    } finally {
      if (!booked) {
        booked = true;
        book();
      }
    }
  } as typeof end;
}

function paymentResponseOf(res: express.Response): ReturnType<typeof decodePaymentResponseHeader> | undefined {
  const header = res.getHeader("PAYMENT-RESPONSE");
  return typeof header === "string" ? decodePaymentResponseHeader(header) : undefined;
}

type UpstreamSpend = { costAtomic: bigint; tx?: string; scheme?: PayScheme; payTo?: string };

// What the upstream took: its settled amount when reported, else the full authorization for `exact`
// or computed from usage (LibertAI formula) for `upto`. A success without payment info counts as the
// full ceiling.
function upstreamSpend(model: ModelSpec, out: UpstreamResult, ceiling: bigint): UpstreamSpend | undefined {
  const p = out.payment;
  if (!p) return ok(out.status) ? { costAtomic: ceiling } : undefined;
  if (p.settledAtomic !== undefined) return { costAtomic: p.settledAtomic, tx: p.transaction, scheme: p.scheme, payTo: p.payTo };
  if (!ok(out.status)) return undefined;
  if (p.scheme === "exact") return { costAtomic: p.authorizedAtomic, scheme: p.scheme, payTo: p.payTo };
  return { costAtomic: usageCostAtomic(out.json?.usage ?? {}, model, p.authorizedAtomic), scheme: p.scheme, payTo: p.payTo };
}

type Outcome = { spend?: UpstreamSpend } & (
  | { ok: true; json: any; audio?: UpstreamResult["audio"]; substitutedBy?: string }
  | { ok: false; status: number; message: string; type: string; record: "upstream_error" | "timeout"; retryAfterSec?: number }
);

// Free BlockRun chat models only: a paid model answered by another model is refused.
const substitutable = (m: ModelSpec) => m.billing === "flat" && m.upstream === "blockrun" && kindOf(m) === "chat";

// A substituted id reaches a response header, the body, the sale rows and the HCS message, so it must be a plain id.
const PLAIN_MODEL_ID = /^[A-Za-z0-9._/:-]{1,100}$/;

function isTimeout(err: unknown): boolean {
  return err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
}

export function createApp(deps: AppDeps): Express {
  const { cfg } = deps;
  // A failing recorder must never change the HTTP response.
  const record = (fn: () => void) => {
    try {
      fn();
    } catch (err) {
      log.error(`[requests] ${err instanceof Error ? err.message : "unknown error"}`);
    }
  };
  /** Never throws; returns once `refill` settles or the timeout passes, whichever comes first. */
  const topUpBase = async (refill: (o: { needUsd: number }) => Promise<unknown>, needAtomic: bigint) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([refill({ needUsd: Number(needAtomic) / USDC_ATOMIC_PER_USD }), new Promise((r) => (timer = setTimeout(r, deps.topUpTimeoutMs ?? TOP_UP_TIMEOUT_MS)))]);
    } catch (err) {
      log.warn(`[base] top-up failed: ${err instanceof Error ? err.message : "unknown error"}`);
    } finally {
      clearTimeout(timer);
    }
  };
  const app = express();
  // Client IPs (rate limiting) come from X-Forwarded-For only across this many trusted proxies.
  if (cfg.trustProxyHops > 0) app.set("trust proxy", cfg.trustProxyHops);
  // The client picks the network after validation, so a model is accepted when any enabled network
  // supports it. The 402 offers only the networks that support the model, so a payment on another
  // network never matches an offer.
  const validationNetworks: Env[] = networksWithAccount(cfg).length > 0 ? networksWithAccount(cfg) : cfg.enabledNetworks;

  const cors = corsFor(cfg.corsOrigins);
  app.use(["/api", "/compute/balance", "/v1/models", "/llms.txt", "/.well-known/agent.json"], cors);
  app.use(express.json({ limit: "1mb" }));
  if (process.env.TEE_MODE === "true") {
    app.get("/api/tee", (_req, res) => {
      const status = getTeeStatus();
      // ALEPH_CREDITS_OWNER is baked into the measured image, so this value is attested.
      if (status) res.json(cfg.tee ? { ...status, alephOwner: cfg.tee.alephOwner } : status);
      else res.status(503).json({ error: "tee status unavailable" });
    });
  }
  if (cfg.enabledNetworks.includes("mainnet")) app.use("/compute", computeRoutes({ apiBase: cfg.alephApiBase, fetchFn: deps.fetchAleph }));
  if (deps.db) app.use("/api", dashboardRoutes(cfg, deps.db, deps.gas, deps.baseBalance));

  app.get("/health", (_req, res) => {
    res.json({ ok: true });
  });

  app.get("/llms.txt", (_req, res) => {
    res.type("text/plain; charset=utf-8").send(buildLlmsTxt(cfg));
  });

  app.get("/.well-known/agent.json", (_req, res) => {
    res.json(buildAgentCard(cfg));
  });

  app.get("/v1/models", (_req, res) => {
    const listed = MODELS.filter((m) => !m.delisted && m.networks.some((n) => validationNetworks.includes(n)));
    res.json({ object: "list", data: listed.map((m) => toOpenRouterModel(m, validationNetworks)) });
  });

  const quote = deps.quote ?? catalogQuote;
  const takeSettlement = deps.takeSettlement ?? takeUpfrontSettlement;
  const verifiedPayer = deps.takeVerifiedPayer ?? takeVerifiedPayer;
  const probeLimit = createRateLimiter(deps.unpaidMeteredPerMinute ?? 20, 60_000);
  // amountAtomic is the USD price (atomic USDC) whatever the asset paid.
  // served: what answered in place of the requested free `model` (a fallback, or a substitution by
  // the upstream); its id may be outside the catalog.
  type Served = { id: string; provider: ModelSpec["upstream"]; note: string };
  type Locals = GatewayLocals & { amountAtomic: bigint; paid?: SignedPayment; served?: Served };

  const validateFor = (kind: ModelKind): RequestHandler => async (req, res, next) => {
    const normalize = kind === "image" ? normalizeImageBody : kind === "speech" ? normalizeSpeechBody : normalizeBody;
    const { body, model } = normalize(req.body, validationNetworks);
    const locals = res.locals as Locals;
    locals.body = body;
    locals.model = model;
    locals.requestId = randomUUID();
    // A PAYMENT-SIGNATURE header proves nothing before verification, so only a quote-cache hit
    // (which never probes) skips the limiter.
    if (model.billing === "metered" && quote.peek?.(body, model) === undefined && !probeLimit(req.ip ?? "unknown")) {
      throw new HttpError(429, "too many requests to price, retry in a minute", "rate_limit_exceeded");
    }
    // Upfront (metered) payments are recorded by the handler, which knows they settled.
    if (flowFor(model) === "upfront") {
      locals.amountAtomic = await quote(body, model, "mainnet");
      // Checked before the customer pays: an upstream payment the Base wallet cannot cover would fail after settlement.
      const needAtomic = maxUpstreamFor(locals.amountAtomic);
      const short = (usdc: string | null | undefined) => usdc != null && parseUnits(usdc, 6) < needAtomic;
      let usdc = (await deps.baseBalance?.get())?.usdc;
      if (short(usdc) && deps.topUpBase && needAtomic <= TOP_UP_MAX_UPSTREAM_ATOMIC) {
        await topUpBase(deps.topUpBase, needAtomic);
        usdc = (await deps.baseBalance?.get())?.usdc;
      }
      if (short(usdc)) {
        const lower = { chat: "lower max_tokens", image: "lower n", speech: "shorten the input" }[kindOf(model)];
        throw new HttpError(503, `this model is temporarily unavailable, retry later or ${lower}`, "service_unavailable");
      }
      return next();
    }
    afterRealEnd(res, () => {
      if (res.statusCode >= 400) return;
      let settled: ReturnType<typeof decodePaymentResponseHeader> | undefined;
      try {
        settled = paymentResponseOf(res);
        if (!settled?.success) return;
        const served = locals.served ?? { id: locals.model.id, provider: locals.model.upstream, note: undefined };
        deps.onSettled({
          network: String(settled.network).endsWith("mainnet") ? "mainnet" : "testnet",
          payer: settled.payer ?? "",
          txId: settled.transaction,
          amountAtomic: locals.amountAtomic,
          asset: locals.paid?.asset ?? "USDC",
          nativeAtomic: locals.paid?.nativeAtomic ?? locals.amountAtomic,
          requestId: locals.requestId,
          model: served.id,
          provider: served.provider,
          ...(served.note ? { note: served.note } : {}),
        });
      } catch (err) {
        log.error(
          `[settled] recording failed request=${locals.requestId} tx=${settled?.transaction ?? "unknown"} payer=${settled?.payer ?? "unknown"} amount=${locals.amountAtomic}: ${err instanceof Error ? err.message : "unknown error"}`,
        );
      }
    });
    next();
  };

  // Never throws: every upstream failure becomes an Outcome.
  async function callUpstream(model: ModelSpec, body: Locals["body"], requestId: string, payer: string, ceiling?: bigint): Promise<Outcome> {
    const metered = model.billing === "metered";
    let spend: UpstreamSpend | undefined;
    try {
      const out = await deps.upstream(model, body, {
        timeoutMs: { chat: UPSTREAM_TIMEOUT_MS, image: IMAGE_TIMEOUT_MS, speech: SPEECH_TIMEOUT_MS }[kindOf(model)],
        ...(ceiling !== undefined ? { maxPaymentAtomic: ceiling } : {}),
      });
      spend = metered && ceiling !== undefined ? upstreamSpend(model, out, ceiling) : undefined;
      const fail = (message: string) => ({ ok: false as const, status: 502, message, type: "upstream_error", record: "upstream_error" as const, spend });
      if (out.status === 429) {
        log.warn(`[upstream] ${model.id} request=${requestId} payer=${payer} rate limited, retry after ${out.retryAfterSec ?? "unspecified"}s`);
        return {
          ok: false,
          status: 429,
          message: "the upstream is rate limited, retry shortly",
          type: "rate_limit_exceeded",
          record: "upstream_error",
          spend,
          ...(out.retryAfterSec !== undefined ? { retryAfterSec: out.retryAfterSec } : {}),
        };
      }
      if (!ok(out.status)) {
        const detail = out.json?.error?.message ?? out.json?.error;
        const text = typeof detail === "string" && detail ? detail.slice(0, 200) : "";
        if (metered) {
          log.error(`[upstream] ${model.id} request=${requestId} status=${out.status}: ${text}`);
          return fail(`upstream returned ${out.status}`);
        }
        return fail(`upstream returned ${out.status}${text ? `: ${text}` : ""}`);
      }
      if (kindOf(model) === "speech" && out.audio) {
        if (out.audio.bytes.length === 0) return fail("upstream returned no audio");
        return { ok: true, json: undefined, audio: out.audio, spend };
      }
      if (out.json === undefined || out.json === null) return fail("upstream returned an unparseable response");
      const served = out.json?.model;
      let substitutedBy: string | undefined;
      if (typeof served === "string" && !servedMatches(model, served)) {
        // BlockRun answers a saturated free model with another free one; a paid model must be the one paid for.
        if (!substitutable(model) || !PLAIN_MODEL_ID.test(served)) {
          log.error(`[upstream] ${model.id} request=${requestId} served ${JSON.stringify(served.slice(0, 100))}`);
          return fail("upstream served a different model");
        }
        log.warn(`[upstream] ${model.id} request=${requestId} payer=${payer} substituted by upstream with ${served}`);
        substitutedBy = served;
      }
      if (kindOf(model) === "speech") {
        if (!inlineAudioOf(out.json) && !audioUrlOf(out.json)) {
          log.error(`[upstream] ${model.id} request=${requestId} returned no audio`);
          return fail("upstream returned no audio");
        }
      } else if (kindOf(model) === "image") {
        if (!imagesOf(out.json, (body as ImageBody).n)) {
          log.error(`[upstream] ${model.id} request=${requestId} returned no usable images`);
          return fail("upstream returned no image");
        }
      } else if (!Array.isArray(out.json.choices) || out.json.choices.length === 0) {
        log.error(`[upstream] ${model.id} request=${requestId} returned no choices`);
        return fail("upstream returned an empty completion");
      }
      return { ok: true, json: out.json, spend, ...(substitutedBy ? { substitutedBy } : {}) };
    } catch (err) {
      const signed = signedPaymentOf(err);
      // Signed but no answer: the upstream may have taken up to the authorization.
      if (metered && signed) spend = { costAtomic: signed.authorizedAtomic, scheme: signed.scheme, payTo: signed.payTo };
      if (err instanceof PriceCeilingError) {
        quote.invalidate?.(body, model);
        log.warn(`[upstream] ${model.id} request=${requestId}: ${err.message}`);
        return { ok: false, status: 502, message: "upstream price changed, retry the request", type: "upstream_error", record: "upstream_error" };
      }
      if (isTimeout(err)) return { ok: false, status: 504, message: "upstream timed out", type: "upstream_timeout", record: "timeout", spend };
      log.error(`[upstream] ${model.id} request=${requestId}: ${err instanceof Error ? err.message : "unknown error"}`);
      return { ok: false, status: 502, message: "upstream request failed", type: "upstream_error", record: "upstream_error", spend };
    }
  }

  // Sets locals.served and the response `model` to what answered.
  const serveAs = (o: Extract<Outcome, { ok: true }>, locals: Locals, served: Served): Outcome => {
    locals.served = served;
    return { ...o, json: { ...o.json, model: served.id } };
  };

  // A rate limited free chat model is retried once on each eligible free model, in order, until one
  // answers. Any other failure ends the fallback as is.
  async function withFreeFallback(model: ModelSpec, body: Locals["body"], requestId: string, network: Env, payer: string, locals: Locals): Promise<Outcome> {
    let outcome = await callUpstream(model, body, requestId, payer);
    if (outcome.ok && outcome.substitutedBy) {
      return serveAs(outcome, locals, { id: outcome.substitutedBy, provider: model.upstream, note: `served by upstream substitution for ${model.id}` });
    }
    if (outcome.ok || outcome.status !== 429 || kindOf(model) !== "chat") return outcome;
    let retryAfterSec = outcome.retryAfterSec;
    for (const fallback of freeFallbacks(model, body as ChatBody, network)) {
      const next = await callUpstream(fallback, body, requestId, payer);
      if (next.ok) {
        log.warn(`[upstream] ${model.id} rate limited, served by ${fallback.id} request=${requestId} payer=${payer}`);
        return serveAs(next, locals, { id: next.substitutedBy ?? fallback.id, provider: fallback.upstream, note: `fallback from ${model.id}` });
      }
      if (next.status !== 429) return next;
      if (next.retryAfterSec !== undefined && (retryAfterSec === undefined || next.retryAfterSec > retryAfterSec)) retryAfterSec = next.retryAfterSec;
      outcome = next;
    }
    return retryAfterSec === undefined ? outcome : { ...outcome, retryAfterSec };
  }

  const serve: RequestHandler = async (req, res) => {
    const locals = res.locals as Locals;
    const { body, model, requestId } = locals;
    const signature = req.header("payment-signature");
    const network = paidNetwork(signature) ?? modelNetworks(cfg, model)[0] ?? "testnet";
    if (flowFor(model) === "authorization") {
      locals.paid = signedPayment(signature);
      locals.amountAtomic = locals.paid?.usdAtomic ?? (await quote(body, model, network));
    }
    const amountAtomic = locals.amountAtomic;
    record(() =>
      deps.requests?.start({ id: requestId, env: network, model: model.id, provider: model.upstream, priceAtomic: amountAtomic }),
    );
    const finish = (r: Parameters<RequestRecorder["finish"]>[1]) => record(() => deps.requests?.finish(requestId, r));
    const reply = async (o: Outcome) => {
      if (o.ok && kindOf(model) === "speech") {
        await replyAudio(o, body as SpeechBody);
      } else if (o.ok && kindOf(model) === "image") {
        const image = body as ImageBody;
        const created = Number.isInteger(o.json?.created) ? o.json.created : Math.floor(Date.now() / 1000);
        const json = await toOpenAiImages(imagesOf(o.json, image.n)!, image.response_format, created, deps.fetchImage);
        finish({ status: "ok" });
        res.status(200).json(json);
      } else if (o.ok) {
        const usage = o.json?.usage;
        finish({
          status: "ok",
          promptTokens: Number.isFinite(usage?.prompt_tokens) ? usage.prompt_tokens : undefined,
          completionTokens: Number.isFinite(usage?.completion_tokens) ? usage.completion_tokens : undefined,
          ...(locals.served ? { model: locals.served.id } : {}),
        });
        if (locals.served) {
          res.setHeader(REQUESTED_MODEL_HEADER, model.id);
          res.setHeader(SERVED_MODEL_HEADER, locals.served.id);
        }
        res.status(200).json(o.json);
      } else {
        finish({ status: o.record });
        if (o.retryAfterSec !== undefined) res.setHeader("Retry-After", String(o.retryAfterSec));
        openAiError(res, o.status, o.message, o.type);
      }
    };

    // The upstream has been paid by now: a download failure still hands the customer the URL.
    const replyAudio = async (o: Extract<Outcome, { ok: true }>, speech: SpeechBody) => {
      let audio = o.audio;
      const inline = audio ? undefined : inlineAudioOf(o.json);
      if (inline) audio = { bytes: inline, contentType: null };
      const url = audio ? undefined : audioUrlOf(o.json);
      if (url) {
        try {
          audio = await fetchAudio(url, deps.fetchAudio ?? fetch).then((a) => ({ bytes: a.bytes, contentType: a.contentType ?? null }));
        } catch (err) {
          log.error(`[upstream] ${model.id} request=${requestId} audio download failed: ${err instanceof Error ? err.message : "unknown error"}`);
          finish({ status: "upstream_error" });
          openAiError(res, 502, `audio download failed, it is at ${url}`, "upstream_error");
          return;
        }
      }
      finish({ status: "ok" });
      res.status(200).type(audioContentType(audio!.contentType, speech.response_format)).send(Buffer.from(audio!.bytes));
    };

    const verified = verifiedPayer(signature);
    if (flowFor(model) === "authorization") {
      await reply(await withFreeFallback(model, body, requestId, network, verified ?? "unknown", locals));
      return;
    }

    // Upfront: the customer has already paid. Every path below refunds what was not used.
    const settled = takeSettlement(signature);
    if (!settled) {
      log.error(
        `[upfront] UNEXPECTED request=${requestId} model=${model.id} reached the handler without a recorded settlement; the customer may have paid and no refund was sent, check the facilitator for this payment`,
      );
      finish({ status: "upstream_error" });
      openAiError(res, 500, "payment state unknown, contact the operator", "internal_error");
      return;
    }
    if (!deps.sales) {
      log.error(`[upfront] request=${requestId} no sale store configured; customer tx ${settled.txId} is unrecorded`);
      finish({ status: "upstream_error" });
      openAiError(res, 503, "paid models are unavailable", "service_unavailable");
      return;
    }
    // Everything below is in USD (atomic USDC); an HBAR payment converts back to tinybars only for
    // the refund, at the ratio it was paid at, so the customer's USD outcome matches a USDC payment.
    const signed = signedPayment(signature) ?? { asset: "USDC", nativeAtomic: settled.amountAtomic, usdAtomic: settled.amountAtomic };
    const hbar = signed.asset === "HBAR";
    const paid = signed.usdAtomic;
    const toNative = (usd: bigint) => (hbar ? refundTinybars(usd, paid, signed.nativeAtomic) : usd);
    let saleId: number;
    try {
      saleId = deps.sales.begin({
        env: settled.network,
        payer: settled.payer,
        paidAtomic: paid,
        ...(hbar ? { asset: "HBAR" as const, paidNativeAtomic: signed.nativeAtomic } : {}),
        customerTx: settled.txId,
        requestId,
        model: model.id,
        provider: model.upstream,
      });
    } catch (err) {
      finish({ status: "upstream_error" });
      if (err instanceof SaleReplayError) {
        log.warn(`[upfront] request=${requestId} settlement ${settled.txId} was already served, refusing the replay`);
        openAiError(res, 409, "this payment was already used", "payment_replayed");
      } else {
        // Fail closed: without a ledger row the payment could be replayed, so nothing is served.
        log.error(
          `[upfront] request=${requestId} could not record customer tx ${settled.txId} (payer ${settled.payer}, ${paid} atomic): ${err instanceof Error ? err.message : "unknown error"}`,
        );
        openAiError(res, 503, "ledger unavailable, contact the operator with your payment transaction", "service_unavailable");
      }
      return;
    }

    const outcome: Outcome =
      paid === amountAtomic
        ? await callUpstream(model, body, requestId, settled.payer || "unknown", maxUpstreamFor(paid))
        : { ok: false, status: 409, message: "payment does not match the current price, retry", type: "price_mismatch", record: "upstream_error" };
    // A failure the upstream still billed (or may have billed) is charged like a success, so it never costs Rhizo money;
    // an unbilled failure keeps only the fixed fee.
    const spend = outcome.spend ?? { costAtomic: 0n };
    const { refundAtomic } = outcome.ok || spend.costAtomic > 0n ? settleAmounts(paid, spend.costAtomic) : failureAmounts(paid);
    const refundNative = toNative(refundAtomic);
    let refundTx: string | undefined;
    let owed = false;
    if (refundNative > 0n) {
      try {
        if (!deps.sendRefund) throw new Error("no refund sender configured");
        refundTx = hbar
          ? await deps.sendRefund(settled.network, settled.payer, refundNative, "HBAR")
          : await deps.sendRefund(settled.network, settled.payer, refundNative);
      } catch (err) {
        owed = true;
        const txId = (err as { txId?: unknown } | null)?.txId;
        refundTx = typeof txId === "string" ? txId : undefined;
        log.error(
          `[refund] ${settled.network} request=${requestId} to=${settled.payer} amount=${refundNative} ${signed.asset} failed (owed, tx ${refundTx ?? "none"}): ${err instanceof Error ? err.message : "unknown error"}`,
        );
      }
    }
    try {
      deps.sales.finalize(saleId, {
        upstreamCostAtomic: spend.costAtomic,
        upstreamTx: spend.tx,
        refundAtomic,
        ...(hbar ? { refundNativeAtomic: refundNative } : {}),
        refundTx,
        owed,
        ...(spend.scheme ? { upstreamScheme: spend.scheme } : {}),
        ...(spend.payTo ? { upstreamPayTo: spend.payTo } : {}),
      });
    } catch (err) {
      log.error(
        `[sale] request=${requestId} finalizing sale ${saleId} (customer tx ${settled.txId}, payer ${settled.payer}, paid ${paid}) failed: ${err instanceof Error ? err.message : "unknown error"}; outcome: upstream cost ${spend.costAtomic} tx ${spend.tx ?? "none"}, refund ${refundAtomic} tx ${refundTx ?? "none"}${owed ? " OWED" : ""}`,
      );
    }
    if (refundNative > 0n) {
      res.setHeader(REFUND_AMOUNT_HEADER, refundNative.toString());
      res.setHeader(REFUND_ASSET_HEADER, signed.asset);
    }
    if (refundTx && !owed) res.setHeader(REFUND_TX_HEADER, refundTx);
    await reply(outcome);
  };

  app.post("/v1/chat/completions", validateFor("chat"), deps.payment, serve);
  app.post("/v1/images/generations", validateFor("image"), deps.payment, serve);
  app.post("/v1/audio/speech", validateFor("speech"), deps.payment, serve);

  // Compute credits: verify, buy from LibertAI, then the middleware settles only on a status < 400.
  // reservedAtomic covers purchases in flight; recentSpend covers settled ones the cached Base balance does not show yet.
  let reservedAtomic = 0n;
  const recentSpend: { atomic: bigint; at: number }[] = [];
  // Hedera transaction ids that reached the purchase step, whatever its outcome: one signed transfer buys at most once.
  const usedPayments = new Map<string, number>();
  // Payers with an order between its purchase step and both the end of the response and LibertAI's final outcome.
  const busyPayers = new Set<string>();
  // USD atomic of those orders: each may still become an unpaid delivery, so it counts against the loss limit.
  let inFlightAtomic = 0n;
  type CreditState = CreditLocals & {
    usdAtomic: bigint;
    release: () => void;
    /** Marks the purchase started, after which only the handler releases the reservation; false if already released. */
    startPurchase: () => boolean;
    payer?: string;
    paid?: SignedPayment;
    bought?: CreditBuy;
  };
  // Without a DB, unpaid deliveries cannot be read: every payer counts as blocked and the breaker as open.
  const payerBlocked = (payer: string) => !deps.db || hasUnpaidDelivery(deps.db, CREDIT_NETWORK, payer);
  const lossLimitReached = (usdAtomic: bigint) => {
    if (!deps.db) return true;
    const booked = unpaidDeliveryUsdSince(deps.db, CREDIT_NETWORK, new Date(Date.now() - CREDIT_LOSS_WINDOW_MS).toISOString());
    return BigInt(Math.round(booked * USDC_ATOMIC_PER_USD)) + inFlightAtomic + usdAtomic > CREDIT_UNPAID_LIMIT_ATOMIC;
  };
  const PAYER_REFUSED = "compute credits are not available for this payer";
  const UNAVAILABLE = "compute credits temporarily unavailable";
  // An alias (EVM address or key) can name an account whose 0.0.N form is blocked: only the numeric form is matched.
  const ALIAS_PAYER = "the payment must be debited from a numeric Hedera account id (0.0.N), not an alias";

  const validateCredits: RequestHandler = async (req, res, next) => {
    const order = parseCreditOrder(req.body);
    if ("error" in order) {
      res.status(400).json({ error: order.error });
      return;
    }
    const usdAtomic = BigInt(Math.round(order.usd * USDC_ATOMIC_PER_USD));
    if (lossLimitReached(usdAtomic)) {
      res.status(503).json({ error: UNAVAILABLE });
      return;
    }
    // Unverified here: a forged payer can only refuse itself. The handler checks again after verify.
    const claimed = hederaPaymentOf(req.header("payment-signature"))?.payer;
    if (claimed && !isNumericAccountId(claimed)) {
      res.status(400).json({ error: ALIAS_PAYER });
      return;
    }
    if (claimed && payerBlocked(claimed)) {
      res.status(403).json({ error: PAYER_REFUSED });
      return;
    }
    /** Wallet USDC this order needs: what is reserved and recently spent, the order, and the float left after it. */
    const neededAtomic = () => {
      const now = Date.now();
      while (recentSpend.length > 0 && now - recentSpend[0]!.at > CREDIT_RECENT_SPEND_MS) recentSpend.shift();
      const recent = recentSpend.reduce((sum, r) => sum + r.atomic, 0n);
      return reservedAtomic + recent + usdAtomic + CREDIT_FLOAT_FLOOR_ATOMIC;
    };
    const floatShort = (usdc: string) => parseUnits(usdc, 6) < neededAtomic();
    let usdc = (await deps.baseBalance?.get())?.usdc;
    // A stale balance would let each expired recentSpend entry re-open the float.
    let stale = deps.baseBalance?.stale?.() ?? false;
    if (usdc != null && !stale && floatShort(usdc) && deps.topUpBase) {
      let gone = false;
      const onClose = () => (gone = true);
      res.once("close", onClose);
      await topUpBase(deps.topUpBase, neededAtomic());
      usdc = (await deps.baseBalance?.get())?.usdc;
      stale = deps.baseBalance?.stale?.() ?? false;
      res.off("close", onClose);
      if (gone) return;
    }
    // Synchronous from here to the reservation, so concurrent requests see each other's reservations.
    if (usdc == null || stale || floatShort(usdc)) {
      res.status(503).json({ error: UNAVAILABLE });
      return;
    }
    reservedAtomic += usdAtomic;
    let held = true;
    let purchasing = false;
    const release = () => {
      if (!held) return;
      held = false;
      reservedAtomic -= usdAtomic;
    };
    // Covers responses that never reach the purchase (402, verify failure, client gone). Once purchasing, a client
    // that leaves must not free the float LibertAI is spending: the handler's finally releases it.
    res.on("close", () => {
      if (!purchasing) release();
    });
    const locals = res.locals as CreditState;
    locals.creditOrder = { address: getAddress(order.address), usd: order.usd };
    locals.requestId = randomUUID();
    locals.usdAtomic = usdAtomic;
    locals.release = release;
    locals.startPurchase = () => {
      if (held) purchasing = true;
      return held;
    };
    afterRealEnd(res, () => {
      const bought = locals.bought;
      if (!bought) return;
      const { address, usd } = locals.creditOrder;
      let settled: ReturnType<typeof decodePaymentResponseHeader> | undefined;
      try {
        settled = paymentResponseOf(res);
      } catch {
        settled = undefined;
      }
      if (res.statusCode >= 400 || !settled?.success) {
        log.error(
          `[compute] UNPAID delivery request=${locals.requestId}: ${usd} USD of credits went to ${address} (message ${bought.messageHash}, LibertAI tx ${bought.tx ?? "unknown"}) but the customer's payment did not settle (status ${res.statusCode})`,
        );
        unpaidDelivery(locals.requestId, bought, locals.payer ?? "unknown");
        return;
      }
      const amountAtomic = locals.paid?.usdAtomic ?? creditPriceAtomic(usd);
      try {
        deps.onSettled({
          network: String(settled.network).endsWith("mainnet") ? "mainnet" : "testnet",
          payer: settled.payer ?? "",
          txId: settled.transaction,
          amountAtomic,
          asset: locals.paid?.asset ?? "USDC",
          nativeAtomic: locals.paid?.nativeAtomic ?? amountAtomic,
          requestId: locals.requestId,
          model: "aleph-credits",
          provider: "libertai-credits",
          note: `Aleph credits to ${address}: ${bought.messageHash}`,
          upstream: { costAtomic: bought.paidAtomic, ...(bought.payTo ? { payTo: bought.payTo } : {}), ...(bought.tx ? { tx: bought.tx } : {}) },
        });
      } catch (err) {
        log.error(
          `[compute] recording failed request=${locals.requestId} tx=${settled.transaction} payer=${settled.payer ?? "unknown"} credits to ${address} message ${bought.messageHash}: ${err instanceof Error ? err.message : "unknown error"}`,
        );
      }
    });
    next();
  };

  const bookCreditLoss = (e: Omit<UpstreamLoss, "env">) => {
    try {
      if (!deps.onCreditLoss) throw new Error("no credit loss recorder configured");
      deps.onCreditLoss({ env: CREDIT_NETWORK, ...e });
    } catch (err) {
      log.error(
        `[compute] booking loss failed request=${e.requestId} cost=${e.costAtomic} tx=${e.tx ?? "unknown"} (${e.note}): ${err instanceof Error ? err.message : "unknown error"}`,
      );
    }
  };
  const unpaidDelivery = (requestId: string, bought: CreditBuy, payer: string) =>
    bookCreditLoss({
      requestId,
      costAtomic: bought.paidAtomic,
      ...(bought.payTo ? { payTo: bought.payTo } : {}),
      ...(bought.tx ? { tx: bought.tx } : {}),
      note: unpaidDeliveryNote(bought.messageHash, payer),
    });
  const owedByLibertai = (requestId: string, err: unknown): boolean => {
    const p = paymentOf(err);
    if (!p) return false;
    const why = err instanceof Error ? err.message : "unknown error";
    bookCreditLoss({
      requestId,
      costAtomic: p.amountAtomic,
      ...(p.payTo ? { payTo: p.payTo } : {}),
      ...(p.transaction ? { tx: p.transaction } : {}),
      note: `owed by LibertAI: ${why.slice(0, 200)}`,
    });
    return true;
  };

  class CreditTimeoutError extends Error {
    constructor() {
      super("LibertAI credits purchase timed out");
      this.name = "CreditTimeoutError";
    }
  }

  // Gives up with CreditTimeoutError past the timeout; `late` then settles once the purchase's own outcome is booked.
  async function buyCreditsTimed(
    usd: number,
    address: string,
    requestId: string,
    payer: string,
  ): Promise<{ out?: CreditBuy; err?: unknown; signed: boolean; late?: Promise<void> }> {
    const ceiling = BigInt(Math.round(usd * USDC_ATOMIC_PER_USD));
    const pf = (deps.creditsFetch ?? ((max: bigint) => paidFetch(cfg, { maxAtomic: max })))(ceiling);
    const abort = new AbortController();
    const timed = Object.assign((input: Parameters<typeof fetch>[0], init?: RequestInit) => pf(input, { ...init, signal: abort.signal }), {
      takePayment: () => pf.takePayment(),
      signedPayTo: () => pf.signedPayTo(),
    }) as PaidFetch;
    const buy = buyCredits(usd, { paidFetch: timed, url: cfg.libertaiCreditsUrl, owner: address });
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        abort.abort();
        reject(new CreditTimeoutError());
      }, deps.creditTimeoutMs ?? CREDIT_TIMEOUT_MS);
    });
    try {
      return { out: await Promise.race([buy, timeout]), signed: true };
    } catch (err) {
      const signed = pf.signedPayTo() !== undefined || paymentOf(err) !== undefined;
      if (err instanceof CreditTimeoutError) {
        const late = buy.then(
          (bought) => {
            log.error(`[compute] request=${requestId} LibertAI answered after the timeout: credits ${bought.messageHash} delivered to ${address} unpaid`);
            unpaidDelivery(requestId, bought, payer);
          },
          (lateErr) => {
            if (owedByLibertai(requestId, lateErr)) log.error(`[compute] request=${requestId} LibertAI took our payment and failed after the timeout, owed by LibertAI`);
          },
        );
        return { err, signed, late };
      }
      return { err, signed };
    } finally {
      clearTimeout(timer);
    }
  }

  const sellCredits: RequestHandler = async (req, res) => {
    const locals = res.locals as CreditState;
    const { creditOrder, requestId, usdAtomic } = locals;
    let late: Promise<void> | undefined;
    let unlockPayer: (() => void) | undefined;
    try {
      const signature = req.header("payment-signature");
      const hedera = hederaPaymentOf(signature);
      if (!hedera) {
        res.status(400).json({ error: "unreadable payment signature" });
        return;
      }
      const { txId, payer } = hedera;
      if (!isNumericAccountId(payer)) {
        res.status(400).json({ error: ALIAS_PAYER });
        return;
      }
      const now = Date.now();
      for (const [k, at] of usedPayments) if (now - at > CREDIT_USED_PAYMENT_TTL_MS) usedPayments.delete(k);
      if (usedPayments.has(txId)) {
        log.warn(`[compute] request=${requestId} payer=${payer} refused Hedera tx ${txId}, already used for a credits purchase`);
        res.status(409).json({ error: "this payment was already used" });
        return;
      }
      if (payerBlocked(payer)) {
        log.warn(`[compute] request=${requestId} refused payer ${payer}: unpaid delivery on record`);
        res.status(403).json({ error: PAYER_REFUSED });
        return;
      }
      if (busyPayers.has(payer)) {
        res.status(409).json({ error: "a credits order from this payer is already in progress" });
        return;
      }
      // Other orders may have started buying during verify. Synchronous from here to inFlightAtomic += usdAtomic.
      if (lossLimitReached(usdAtomic)) {
        res.status(503).json({ error: UNAVAILABLE });
        return;
      }
      // The client left before the purchase and its reservation is gone: buy nothing.
      if (!locals.startPurchase()) return;
      usedPayments.set(txId, now);
      busyPayers.add(payer);
      inFlightAtomic += usdAtomic;
      // The order stays in flight until the response is closed (so an unpaid delivery is booked) and LibertAI's outcome is known.
      let waiting = 2;
      const unlock = () => {
        if (--waiting > 0) return;
        busyPayers.delete(payer);
        inFlightAtomic -= usdAtomic;
      };
      unlockPayer = unlock;
      if (res.closed) unlock();
      else res.on("close", unlock);
      locals.payer = payer;
      locals.paid = signedPayment(signature);
      const bought = await buyCreditsTimed(creditOrder.usd, creditOrder.address, requestId, payer);
      const { out, err, signed } = bought;
      late = bought.late;
      // Any signed upstream payment may have settled: count it against the float until the balance shows it.
      if (signed) recentSpend.push({ atomic: usdAtomic, at: Date.now() });
      if (!out) {
        const p = paymentOf(err);
        const why = err instanceof Error ? err.message : "unknown error";
        if (p) {
          log.error(
            `[compute] request=${requestId} payer=${payer} purchase failed after LibertAI took ${p.amountAtomic} atomic USDC (tx ${p.transaction ?? "unknown"}, payTo ${p.payTo ?? "unknown"}), owed by LibertAI: ${why}`,
          );
          owedByLibertai(requestId, err);
        } else {
          log.error(`[compute] request=${requestId} payer=${payer} purchase of ${creditOrder.usd} USD for ${creditOrder.address} failed: ${why}`);
        }
        res.status(502).json({ error: CREDIT_FAILED });
        return;
      }
      locals.bought = out;
      log.info(`[compute] request=${requestId} payer=${payer} bought ${creditOrder.usd} USD of credits for ${creditOrder.address}: ${out.messageHash}`);
      res.status(200).json({
        address: creditOrder.address,
        usd: creditOrder.usd,
        credits: Math.round(creditOrder.usd * CREDITS_PER_USD),
        messageHash: out.messageHash,
        alephMessageUrl: `${cfg.alephApiBase}/api/v0/messages/${out.messageHash}`,
        paymentTx: out.tx ?? null,
        note: "credits arrive on the address within a few minutes",
      });
    } finally {
      locals.release();
      if (unlockPayer) {
        if (late) void late.finally(unlockPayer);
        else unlockPayer();
      }
    }
  };

  if (cfg.enabledNetworks.includes(CREDIT_NETWORK)) {
    app.post("/compute/credits", validateCredits, deps.payment, sellCredits);
  } else {
    app.post("/compute/credits", (_req, res) => {
      res.status(404).json({ error: "compute credits are sold on mainnet only" });
    });
  }

  const onError: ErrorRequestHandler = (err, _req, res, _next) => {
    if (err instanceof HttpError) {
      res.status(err.status).json(err.body);
      return;
    }
    const status = typeof err?.status === "number" ? err.status : 500;
    openAiError(res, status, status === 500 ? "internal error" : String(err.message), "invalid_request_error");
  };
  app.use(onError);

  return app;
}
