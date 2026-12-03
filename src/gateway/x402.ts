import { HTTPFacilitatorClient, x402ResourceServer } from "@x402/core/server";
import { paymentMiddleware } from "@x402/express";
import { ExactHederaScheme } from "@x402/hedera/exact/server";
import type { RequestHandler } from "express";
import type { Config, Env } from "../config.js";
import { normalizeBody, quoteAtomic, type ChatBody } from "./pricing.js";
import type { ModelSpec } from "./models.js";

export type SettledPayment = {
  network: Env;
  payer: string;
  txId: string;
  amountAtomic: bigint;
  requestId: string;
};

export const USDC_ID: Record<Env, string> = { testnet: "0.0.429274", mainnet: "0.0.456858" };
export const FACILITATOR_URL: Record<Env, string> = {
  testnet: "https://x402.org/facilitator",
  mainnet: "https://api.blocky402.com",
};
export const CAIP2: Record<Env, `hedera:${Env}`> = { testnet: "hedera:testnet", mainnet: "hedera:mainnet" };

// res.locals keys set by the validation middleware in app.ts.
export type GatewayLocals = { body: ChatBody; model: ModelSpec; network: Env; requestId: string };

export function networksWithAccount(cfg: Config): Env[] {
  return cfg.enabledNetworks.filter((n) => cfg.hedera[n]?.account);
}

export function buildPaymentMiddleware(cfg: Config): RequestHandler {
  const networks = networksWithAccount(cfg);
  if (networks.length === 0) throw new Error("no enabled network has a Hedera account configured");

  const server = new x402ResourceServer(networks.map((n) => new HTTPFacilitatorClient({ url: FACILITATOR_URL[n] })));
  for (const n of networks) server.register(CAIP2[n], new ExactHederaScheme());

  const accepts = networks.map((n) => ({
    scheme: "exact",
    network: CAIP2[n],
    payTo: cfg.hedera[n]!.account,
    price: (ctx: { adapter: { getBody?(): unknown } }) => {
      // The body was already validated by app.ts; normalizing again is idempotent.
      const { body, model } = normalizeBody(ctx.adapter.getBody?.(), n);
      return { amount: quoteAtomic(body, model).toString(), asset: USDC_ID[n] };
    },
  }));

  return paymentMiddleware(
    { "POST /v1/chat/completions": { accepts, description: "OpenAI-compatible chat completion", mimeType: "application/json" } },
    server,
  );
}
