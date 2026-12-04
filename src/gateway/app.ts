import { randomUUID } from "node:crypto";
import { decodePaymentResponseHeader, decodePaymentSignatureHeader } from "@x402/core/http";
import express, { type ErrorRequestHandler, type Express, type RequestHandler } from "express";
import type { Config, Env } from "../config.js";
import { corsFor, dashboardRoutes } from "../dashboard/routes.js";
import type { Db } from "../db/index.js";
import { HttpError } from "./errors.js";
import { buildLlmsTxt } from "./llms.js";
import { PriceCeilingError } from "../base/x402client.js";
import { MODELS, servedMatches, toOpenRouterModel, type ModelSpec } from "./models.js";
import { maxUpstreamFor, normalizeBody, usageCostAtomic } from "./pricing.js";
import { catalogQuote, type Quote } from "./quote.js";
import type { UpstreamCost } from "./refunds.js";
import { UPSTREAM_TIMEOUT_MS, type UpstreamFn, type UpstreamResult } from "./upstream.js";
import { modelNetworks, networksWithAccount, type GatewayLocals, type SettledPayment } from "./x402.js";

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
  /** Called synchronously whenever a metered upstream was paid, whether or not the response is then served. */
  onUpstreamCost?: (c: UpstreamCost) => void;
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

// What the upstream took: its settled amount when reported, else computed from usage (LibertAI formula).
function upstreamCost(model: ModelSpec, out: UpstreamResult): bigint | undefined {
  const p = out.payment;
  if (!p) return undefined;
  if (p.settledAtomic !== undefined) return p.settledAtomic;
  if (out.status < 200 || out.status >= 300) return undefined;
  return usageCostAtomic(out.json?.usage ?? {}, model, p.authorizedAtomic);
}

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
  type Locals = GatewayLocals & { amountAtomic: bigint; upstreamCostAtomic?: bigint };

  const validate: RequestHandler = async (req, res, next) => {
    const { body, model } = normalizeBody(req.body, validationNetworks);
    const locals = res.locals as Locals;
    locals.body = body;
    locals.model = model;
    locals.requestId = randomUUID();
    locals.amountAtomic = await quote(body, model);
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
          upstreamCostAtomic: locals.upstreamCostAtomic,
        });
      } catch (err) {
        console.error(`[settled] handler failed request=${locals.requestId}: ${err instanceof Error ? err.message : "unknown error"}`);
      }
    });
    next();
  };

  app.post("/v1/chat/completions", validate, deps.payment, async (req, res) => {
    const locals = res.locals as Locals;
    const { body, model, requestId, amountAtomic } = locals;
    const metered = model.billing === "metered";
    const network = paidNetwork(req.header("payment-signature")) ?? modelNetworks(cfg, model)[0] ?? "testnet";
    record(() =>
      deps.requests?.start({ id: requestId, env: network, model: model.id, provider: model.upstream, priceAtomic: amountAtomic }),
    );
    const finish = (r: Parameters<RequestRecorder["finish"]>[1]) => record(() => deps.requests?.finish(requestId, r));
    try {
      const out = await deps.upstream(model, body, {
        timeoutMs: UPSTREAM_TIMEOUT_MS,
        ...(metered ? { maxPaymentAtomic: maxUpstreamFor(amountAtomic) } : {}),
      });
      const cost = metered ? upstreamCost(model, out) : undefined;
      if (cost !== undefined) {
        locals.upstreamCostAtomic = cost;
        record(() =>
          deps.onUpstreamCost?.({
            env: network,
            requestId,
            provider: model.upstream,
            model: model.id,
            costAtomic: cost,
            payTo: out.payment!.payTo,
            transaction: out.payment!.transaction,
          }),
        );
      }
      if (out.status < 200 || out.status >= 300) {
        finish({ status: "upstream_error" });
        const detail = out.json?.error?.message ?? out.json?.error;
        const text = typeof detail === "string" && detail ? detail.slice(0, 200) : "";
        if (metered) {
          console.error(`[upstream] ${model.id} request=${requestId} status=${out.status}: ${text}`);
          openAiError(res, 502, `upstream returned ${out.status}`, "upstream_error");
        } else {
          openAiError(res, 502, `upstream returned ${out.status}${text ? `: ${text}` : ""}`, "upstream_error");
        }
        return;
      }
      if (out.json === undefined || out.json === null) {
        finish({ status: "upstream_error" });
        openAiError(res, 502, "upstream returned an unparseable response", "upstream_error");
        return;
      }
      const served = out.json?.model;
      if (typeof served === "string" && !servedMatches(model, served)) {
        console.error(`[upstream] ${model.id} request=${requestId} served ${served}`);
        finish({ status: "upstream_error" });
        openAiError(res, 502, "upstream served a different model", "upstream_error");
        return;
      }
      const usage = out.json?.usage;
      finish({
        status: "ok",
        promptTokens: Number.isFinite(usage?.prompt_tokens) ? usage.prompt_tokens : undefined,
        completionTokens: Number.isFinite(usage?.completion_tokens) ? usage.completion_tokens : undefined,
      });
      res.status(200).json(out.json);
    } catch (err) {
      if (err instanceof PriceCeilingError) {
        finish({ status: "upstream_error" });
        console.error(`[upstream] ${model.id} request=${requestId}: ${err.message}`);
        openAiError(res, 502, "upstream price changed, retry the request", "upstream_error");
      } else if (isTimeout(err)) {
        finish({ status: "timeout" });
        openAiError(res, 504, "upstream timed out", "upstream_timeout");
      } else {
        finish({ status: "upstream_error" });
        console.error(`[upstream] ${model.id} request=${requestId}: ${err instanceof Error ? err.message : "unknown error"}`);
        openAiError(res, 502, "upstream request failed", "upstream_error");
      }
    }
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
