import { randomUUID } from "node:crypto";
import { decodePaymentResponseHeader } from "@x402/core/http";
import express, { type ErrorRequestHandler, type Express, type RequestHandler } from "express";
import type { Config, Env } from "../config.js";
import { HttpError } from "./errors.js";
import { MODELS, toOpenRouterModel } from "./models.js";
import { normalizeBody, quoteAtomic } from "./pricing.js";
import { UPSTREAM_TIMEOUT_MS, type UpstreamFn } from "./upstream.js";
import { networksWithAccount, type GatewayLocals, type SettledPayment } from "./x402.js";

export type AppDeps = {
  cfg: Config;
  upstream: UpstreamFn;
  payment: RequestHandler;
  onSettled: (e: SettledPayment) => void;
};

function openAiError(res: express.Response, status: number, message: string, type: string) {
  res.status(status).json({ error: { message, type } });
}

function isTimeout(err: unknown): boolean {
  return err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
}

export function createApp(deps: AppDeps): Express {
  const { cfg } = deps;
  const app = express();
  // Validation network: the first enabled network; every enabled network lists the same models.
  const validationNetwork: Env = networksWithAccount(cfg)[0] ?? cfg.enabledNetworks[0] ?? "testnet";

  app.use(express.json({ limit: "1mb" }));

  app.get("/health", (_req, res) => {
    res.json({ ok: true });
  });

  app.get("/v1/models", (_req, res) => {
    res.json({ object: "list", data: MODELS.map(toOpenRouterModel) });
  });

  const validate: RequestHandler = (req, res, next) => {
    const { body, model } = normalizeBody(req.body, validationNetwork);
    const locals = res.locals as GatewayLocals & { amountAtomic: bigint };
    locals.body = body;
    locals.model = model;
    locals.network = validationNetwork;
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

  app.post("/v1/chat/completions", validate, deps.payment, async (_req, res) => {
    const { body, model } = res.locals as GatewayLocals;
    try {
      const out = await deps.upstream(model, body, { timeoutMs: UPSTREAM_TIMEOUT_MS });
      if (out.status < 200 || out.status >= 300) {
        const detail = out.json?.error?.message ?? out.json?.error;
        const suffix = typeof detail === "string" && detail ? `: ${detail.slice(0, 200)}` : "";
        openAiError(res, 502, `upstream returned ${out.status}${suffix}`, "upstream_error");
        return;
      }
      if (out.json === undefined || out.json === null) {
        openAiError(res, 502, "upstream returned an unparseable response", "upstream_error");
        return;
      }
      res.status(200).json(out.json);
    } catch (err) {
      if (isTimeout(err)) openAiError(res, 504, "upstream timed out", "upstream_timeout");
      else openAiError(res, 502, "upstream request failed", "upstream_error");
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
