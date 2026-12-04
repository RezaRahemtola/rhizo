import { randomUUID } from "node:crypto";
import { decodePaymentResponseHeader, decodePaymentSignatureHeader } from "@x402/core/http";
import express, { type ErrorRequestHandler, type Express, type RequestHandler } from "express";
import type { Config, Env } from "../config.js";
import { corsFor, dashboardRoutes } from "../dashboard/routes.js";
import type { Db } from "../db/index.js";
import { HttpError } from "./errors.js";
import { buildLlmsTxt } from "./llms.js";
import { PriceCeilingError, signedPaymentOf } from "../base/x402client.js";
import { MODELS, servedMatches, toOpenRouterModel, type ModelSpec } from "./models.js";
import { maxUpstreamFor, normalizeBody, usageCostAtomic } from "./pricing.js";
import { catalogQuote, type Quote } from "./quote.js";
import { createRateLimiter } from "./ratelimit.js";
import type { RefundInput, RefundOutcome, UpstreamCost } from "./refunds.js";
import { UPSTREAM_TIMEOUT_MS, type UpstreamFn, type UpstreamResult } from "./upstream.js";
import {
  flowFor,
  modelNetworks,
  networksWithAccount,
  signedAmount,
  takeUpfrontSettlement,
  type GatewayLocals,
  type SettledPayment,
  type UpfrontSettlement,
} from "./x402.js";

export const REFUND_TX_HEADER = "X-Rhizo-Refund-Tx";
export const REFUND_AMOUNT_HEADER = "X-Rhizo-Refund-Amount";

// Persistence hooks for request rows; omitted in tests that do not need them.
export type RequestRecorder = {
  start: (r: { id: string; env: Env; model: string; provider: string; priceAtomic: bigint }) => void;
  finish: (
    id: string,
    r: { status: "ok" | "upstream_error" | "timeout"; promptTokens?: number; completionTokens?: number },
  ) => void;
};

export type AppDeps = {
  cfg: Config;
  upstream: UpstreamFn;
  payment: RequestHandler;
  onSettled: (e: SettledPayment) => void;
  requests?: RequestRecorder;
  /** Prices a validated request; must match the payment middleware's price. Defaults to catalog prices. */
  quote?: Quote;
  /** Called synchronously whenever a metered upstream was (or may have been) paid, whether or not the response is then served. */
  onUpstreamCost?: (c: UpstreamCost) => void;
  /** Sends the refund for a metered request before the response goes out; must not throw. */
  refund?: (r: Omit<RefundInput, "owner">) => Promise<RefundOutcome>;
  /** Records the worst-case refund before the upstream call; the id is passed back to `refund`. */
  reserveRefund?: (r: Omit<RefundInput, "owner" | "upstreamCostAtomic" | "pendingId">) => number | undefined;
  /** Whether a customer payment transaction was already recorded; guards against replayed settlements. */
  alreadySettled?: (txId: string) => boolean;
  /** Reads the settlement of an upfront payment from its PAYMENT-SIGNATURE header. */
  takeSettlement?: (paymentSignature: string | undefined) => UpfrontSettlement | undefined;
  /** Metered requests that miss the quote cache (and so may probe the upstream) allowed per client IP per minute. */
  unpaidMeteredPerMinute?: number;
  /** Enables the read-only `/api/*` dashboard routes. */
  db?: Db;
};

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

// What the upstream took: its settled amount when reported, else computed from usage (LibertAI
// formula). A success without payment info counts as the full ceiling.
function upstreamCost(model: ModelSpec, out: UpstreamResult, ceiling: bigint): bigint | undefined {
  const p = out.payment;
  if (!p) return ok(out.status) ? ceiling : undefined;
  if (p.settledAtomic !== undefined) return p.settledAtomic;
  if (!ok(out.status)) return undefined;
  return usageCostAtomic(out.json?.usage ?? {}, model, p.authorizedAtomic);
}

type Outcome =
  | { ok: true; json: any; cost?: bigint }
  | { ok: false; status: number; message: string; type: string; record: "upstream_error" | "timeout"; cost?: bigint };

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
      console.error(`[requests] ${err instanceof Error ? err.message : "unknown error"}`);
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
  app.use(["/api", "/v1/models", "/llms.txt"], cors);
  app.use(express.json({ limit: "1mb" }));
  if (deps.db) app.use("/api", dashboardRoutes(cfg, deps.db));

  app.get("/health", (_req, res) => {
    res.json({ ok: true });
  });

  app.get("/llms.txt", (_req, res) => {
    res.type("text/plain; charset=utf-8").send(buildLlmsTxt(cfg));
  });

  app.get("/v1/models", (_req, res) => {
    const listed = MODELS.filter((m) => m.networks.some((n) => validationNetworks.includes(n)));
    res.json({ object: "list", data: listed.map(toOpenRouterModel) });
  });

  const quote = deps.quote ?? catalogQuote;
  const takeSettlement = deps.takeSettlement ?? takeUpfrontSettlement;
  const probeLimit = createRateLimiter(deps.unpaidMeteredPerMinute ?? 20, 60_000);
  type Locals = GatewayLocals & { amountAtomic: bigint };

  const validate: RequestHandler = async (req, res, next) => {
    const { body, model } = normalizeBody(req.body, validationNetworks);
    const locals = res.locals as Locals;
    locals.body = body;
    locals.model = model;
    locals.requestId = randomUUID();
    // A PAYMENT-SIGNATURE header proves nothing before verification, so only a quote-cache hit
    // (which never probes) skips the limiter.
    if (model.billing === "metered" && quote.peek?.(body, model) === undefined && !probeLimit(req.ip ?? "unknown")) {
      throw new HttpError(429, "too many requests to price, retry in a minute", "rate_limit_exceeded");
    }
    locals.amountAtomic = await quote(body, model);
    // Upfront (metered) payments are recorded by the handler, which knows they settled.
    if (flowFor(model) === "upfront") return next();
    res.on("finish", () => {
      if (res.statusCode >= 400) return;
      try {
        const header = res.getHeader("PAYMENT-RESPONSE");
        if (typeof header !== "string") return;
        const settled = decodePaymentResponseHeader(header);
        if (!settled.success) return;
        deps.onSettled({
          network: String(settled.network).endsWith("mainnet") ? "mainnet" : "testnet",
          payer: settled.payer ?? "",
          txId: settled.transaction,
          amountAtomic: locals.amountAtomic,
          requestId: locals.requestId,
        });
      } catch (err) {
        console.error(`[settled] handler failed request=${locals.requestId}: ${err instanceof Error ? err.message : "unknown error"}`);
      }
    });
    next();
  };

  // Never throws: every upstream failure becomes an Outcome.
  async function callUpstream(model: ModelSpec, body: Locals["body"], requestId: string, network: Env, ceiling?: bigint): Promise<Outcome> {
    const metered = model.billing === "metered";
    const recordCost = (costAtomic: bigint, payTo: string, transaction?: string) =>
      record(() =>
        deps.onUpstreamCost?.({ env: network, requestId, provider: model.upstream, model: model.id, costAtomic, payTo, transaction }),
      );
    try {
      const out = await deps.upstream(model, body, {
        timeoutMs: UPSTREAM_TIMEOUT_MS,
        ...(ceiling !== undefined ? { maxPaymentAtomic: ceiling } : {}),
      });
      const cost = metered && ceiling !== undefined ? upstreamCost(model, out, ceiling) : undefined;
      if (cost !== undefined) recordCost(cost, out.payment?.payTo ?? "unknown", out.payment?.transaction);
      const fail = (message: string) => ({ ok: false as const, status: 502, message, type: "upstream_error", record: "upstream_error" as const, cost });
      if (!ok(out.status)) {
        const detail = out.json?.error?.message ?? out.json?.error;
        const text = typeof detail === "string" && detail ? detail.slice(0, 200) : "";
        if (metered) {
          console.error(`[upstream] ${model.id} request=${requestId} status=${out.status}: ${text}`);
          return fail(`upstream returned ${out.status}`);
        }
        return fail(`upstream returned ${out.status}${text ? `: ${text}` : ""}`);
      }
      if (out.json === undefined || out.json === null) return fail("upstream returned an unparseable response");
      const served = out.json?.model;
      if (typeof served === "string" && !servedMatches(model, served)) {
        console.error(`[upstream] ${model.id} request=${requestId} served ${served}`);
        return fail("upstream served a different model");
      }
      return { ok: true, json: out.json, cost };
    } catch (err) {
      const signed = signedPaymentOf(err);
      if (metered && signed) recordCost(signed.authorizedAtomic, signed.payTo);
      if (err instanceof PriceCeilingError) {
        quote.invalidate?.(body, model);
        console.error(`[upstream] ${model.id} request=${requestId}: ${err.message}`);
        return { ok: false, status: 502, message: "upstream price changed, retry the request", type: "upstream_error", record: "upstream_error" };
      }
      if (isTimeout(err)) return { ok: false, status: 504, message: "upstream timed out", type: "upstream_timeout", record: "timeout" };
      console.error(`[upstream] ${model.id} request=${requestId}: ${err instanceof Error ? err.message : "unknown error"}`);
      return { ok: false, status: 502, message: "upstream request failed", type: "upstream_error", record: "upstream_error" };
    }
  }

  app.post("/v1/chat/completions", validate, deps.payment, async (req, res) => {
    const locals = res.locals as Locals;
    const { body, model, requestId, amountAtomic } = locals;
    const signature = req.header("payment-signature");
    const network = paidNetwork(signature) ?? modelNetworks(cfg, model)[0] ?? "testnet";
    record(() =>
      deps.requests?.start({ id: requestId, env: network, model: model.id, provider: model.upstream, priceAtomic: amountAtomic }),
    );
    const finish = (r: Parameters<RequestRecorder["finish"]>[1]) => record(() => deps.requests?.finish(requestId, r));
    const reply = (o: Outcome) => {
      if (o.ok) {
        const usage = o.json?.usage;
        finish({
          status: "ok",
          promptTokens: Number.isFinite(usage?.prompt_tokens) ? usage.prompt_tokens : undefined,
          completionTokens: Number.isFinite(usage?.completion_tokens) ? usage.completion_tokens : undefined,
        });
        res.status(200).json(o.json);
      } else {
        finish({ status: o.record });
        openAiError(res, o.status, o.message, o.type);
      }
    };

    if (flowFor(model) === "authorization") {
      reply(await callUpstream(model, body, requestId, network));
      return;
    }

    // Upfront: the customer has already paid. Every path below refunds what was not used.
    const settled = takeSettlement(signature);
    if (!settled) {
      console.error(
        `[upfront] UNEXPECTED request=${requestId} model=${model.id} reached the handler without a recorded settlement; the customer may have paid and no refund was sent, check the facilitator for this payment`,
      );
      finish({ status: "upstream_error" });
      openAiError(res, 500, "payment state unknown, contact the operator", "internal_error");
      return;
    }
    let replay = false;
    record(() => {
      replay = deps.alreadySettled?.(settled.txId) ?? false;
    });
    if (replay) {
      console.error(`[upfront] request=${requestId} settlement ${settled.txId} was already served, refusing the replay`);
      finish({ status: "upstream_error" });
      openAiError(res, 409, "this payment was already used", "payment_replayed");
      return;
    }
    const paid = signedAmount(signature) ?? settled.amountAtomic;
    const refundTo = { env: settled.network, payer: settled.payer, paidAtomic: paid, requestId };
    record(() =>
      deps.onSettled({ network: settled.network, payer: settled.payer, txId: settled.txId, amountAtomic: paid, requestId }),
    );
    let pendingId: number | undefined;
    record(() => {
      pendingId = deps.reserveRefund?.(refundTo);
    });
    const outcome: Outcome =
      paid === amountAtomic
        ? await callUpstream(model, body, requestId, settled.network, maxUpstreamFor(paid))
        : { ok: false, status: 409, message: "payment does not match the current price, retry", type: "price_mismatch", record: "upstream_error" };
    const refund = await deps.refund?.({
      ...refundTo,
      upstreamCostAtomic: outcome.ok ? (outcome.cost ?? maxUpstreamFor(paid)) : 0n,
      pendingId,
    });
    if (refund?.refundAtomic) res.setHeader(REFUND_AMOUNT_HEADER, refund.refundAtomic.toString());
    if (refund?.txId) res.setHeader(REFUND_TX_HEADER, refund.txId);
    reply(outcome);
  });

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
