import { HTTPFacilitatorClient, x402ResourceServer, type FacilitatorClient } from "@x402/core/server";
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
export type GatewayLocals = { body: ChatBody; model: ModelSpec; requestId: string };

export function networksWithAccount(cfg: Config): Env[] {
  return cfg.enabledNetworks.filter((n) => cfg.hedera[n]?.account);
}

export function modelNetworks(cfg: Config, model: ModelSpec): Env[] {
  return networksWithAccount(cfg).filter((n) => model.networks.includes(n));
}

const NETWORK_ORDER: Env[] = ["testnet", "mainnet"];

function subsets(items: Env[]): Env[][] {
  const out: Env[][] = [];
  for (let mask = 1; mask < 1 << items.length; mask++) out.push(items.filter((_, i) => mask & (1 << i)));
  return out;
}

// One x402ResourceServer holds a facilitator client per network and routes verify/settle by the
// network of the matched requirement. Route options cannot be filtered per request, so one
// middleware per network subset is built up front and the model picks which one runs.
// The server is initialized exactly once, before this resolves: initialize() clears the shared
// supported-kind maps and must never run while requests are in flight. A network whose
// facilitator did not report an exact kind is not offered for the life of the process.
export async function buildPaymentMiddleware(
  cfg: Config,
  facilitators: Partial<Record<Env, FacilitatorClient>> = {},
): Promise<RequestHandler> {
  const configured = networksWithAccount(cfg).sort((a, b) => NETWORK_ORDER.indexOf(a) - NETWORK_ORDER.indexOf(b));
  if (configured.length === 0) throw new Error("no enabled network has a Hedera account configured");

  const server = new x402ResourceServer(
    configured.map((n) => facilitators[n] ?? new HTTPFacilitatorClient({ url: FACILITATOR_URL[n] })),
  );
  for (const n of configured) server.register(CAIP2[n], new ExactHederaScheme());
  await server.initialize();

  const available = configured.filter((n) => {
    const ok = server.getSupportedKind(2, CAIP2[n], "exact") !== undefined;
    if (!ok) console.error(`[x402] facilitator ${FACILITATOR_URL[n]} offers no exact kind for ${CAIP2[n]}; network disabled`);
    return ok;
  });

  const bySet = new Map<string, RequestHandler>();
  for (const set of subsets(available)) {
    const accepts = set.map((n) => ({
      scheme: "exact",
      network: CAIP2[n],
      payTo: cfg.hedera[n]!.account,
      price: (ctx: { adapter: { getBody?(): unknown } }) => {
        // The body was already validated by app.ts; normalizing again is idempotent.
        const { body, model } = normalizeBody(ctx.adapter.getBody?.(), n);
        return { amount: quoteAtomic(body, model).toString(), asset: USDC_ID[n] };
      },
    }));
    bySet.set(
      set.join(","),
      paymentMiddleware(
        { "POST /v1/chat/completions": { accepts, description: "OpenAI-compatible chat completion", mimeType: "application/json" } },
        server,
        undefined,
        undefined,
        false,
      ),
    );
  }

  return (req, res, next) => {
    const model = (res.locals as Partial<GatewayLocals>).model;
    const set = available.filter((n) => !model || model.networks.includes(n));
    const mw = bySet.get(set.join(","));
    if (!mw) {
      res.status(503).json({ error: { message: "no payment network available for this model", type: "service_unavailable" } });
      return;
    }
    return mw(req, res, next);
  };
}
