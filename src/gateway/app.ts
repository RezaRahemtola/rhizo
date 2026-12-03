import { randomUUID } from "node:crypto";
import { decodePaymentResponseHeader, decodePaymentSignatureHeader } from "@x402/core/http";
import express, { type ErrorRequestHandler, type Express, type RequestHandler } from "express";
import type { Config, Env } from "../config.js";
import { corsFor, dashboardRoutes } from "../dashboard/routes.js";
import type { Db } from "../db/index.js";
import { HttpError } from "./errors.js";
import { buildLlmsTxt } from "./llms.js";
import { MODELS, toOpenRouterModel } from "./models.js";
import { normalizeBody, quoteAtomic } from "./pricing.js";
import { UPSTREAM_TIMEOUT_MS, type UpstreamFn } from "./upstream.js";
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
    res.json({ object: "list", data: MODELS.map(toOpenRouterModel) });
  });

  const validate: RequestHandler = (req, res, next) => {
    const { body, model } = normalizeBody(req.body, validationNetworks);
    const locals = res.locals as GatewayLocals & { amountAtomic: bigint };
    locals.body = body;
    locals.model = model;
    locals.requestId = randomUUID();
    locals.amountAtomic = quoteAtomic(body, model);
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

  app.post("/v1/chat/completions", validate, deps.payment, async (req, res) => {
    const { body, model, requestId, amountAtomic } = res.locals as GatewayLocals & { amountAtomic: bigint };
    const network = paidNetwork(req.header("payment-signature")) ?? modelNetworks(cfg, model)[0] ?? "testnet";
    record(() =>
      deps.requests?.start({ id: requestId, env: network, model: model.id, provider: model.upstream, priceAtomic: amountAtomic }),
    );
    const finish = (r: Parameters<RequestRecorder["finish"]>[1]) => record(() => deps.requests?.finish(requestId, r));
    try {
      const out = await deps.upstream(model, body, { timeoutMs: UPSTREAM_TIMEOUT_MS });
      if (out.status < 200 || out.status >= 300) {
        finish({ status: "upstream_error" });
        const detail = out.json?.error?.message ?? out.json?.error;
        const suffix = typeof detail === "string" && detail ? `: ${detail.slice(0, 200)}` : "";
        openAiError(res, 502, `upstream returned ${out.status}${suffix}`, "upstream_error");
        return;
      }
      if (out.json === undefined || out.json === null) {
        finish({ status: "upstream_error" });
        openAiError(res, 502, "upstream returned an unparseable response", "upstream_error");
        return;
      }
      const served = out.json?.model;
      if (typeof served === "string" && served !== model.upstreamId) {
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
      if (isTimeout(err)) {
        finish({ status: "timeout" });
        openAiError(res, 504, "upstream timed out", "upstream_timeout");
      } else {
        finish({ status: "upstream_error" });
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
