import { HTTPFacilitatorClient, x402ResourceServer, type FacilitatorClient, type RouteConfig } from "@x402/core/server";
import { decodePaymentSignatureHeader } from "@x402/core/http";
import { paymentMiddleware } from "@x402/express";
import { bazaarResourceServerExtension, declareDiscoveryExtension } from "@x402/extensions/bazaar";
import { AccountId } from "@hiero-ledger/sdk";
import { inspectHederaTransaction, normalizeHederaAccountIdentifier } from "@x402/hedera";
import { ExactHederaScheme } from "@x402/hedera/exact/server";
import type { RequestHandler } from "express";
import type { Config, Env } from "../config.js";
import { createHollowChecker, hollowAccountMessage } from "./hollow.js";
import { normalizeImageBody } from "./images.js";
import { normalizeSpeechBody } from "./speech.js";
import { normalizeBody, type GatewayBody } from "./pricing.js";
import { catalogQuote, type Quote } from "./quote.js";
import { HBAR_ASSET, usdToTinybars, type HbarRateSource } from "./hbar.js";
import { findModel, kindOf, type ModelSpec } from "./models.js";
import { log } from "../log.js";
import { creditPriceAtomic, parseCreditOrder } from "../compute/aleph.js";

export type PaidAsset = "USDC" | "HBAR";

export type SettledPayment = {
  network: Env;
  payer: string;
  txId: string;
  /** USD value in atomic USDC; for HBAR, the USD price its tinybar amount was converted from. */
  amountAtomic: bigint;
  asset: PaidAsset;
  /** Amount in the paid asset's smallest unit (tinybars for HBAR). */
  nativeAtomic: bigint;
  requestId: string;
  /** The model that answered, which differs from the requested one after a fallback. */
  model: string;
  provider: string;
  note?: string;
  /** Set for resold purchases (compute credits): what Rhizo paid its supplier on Base. */
  upstream?: { costAtomic: bigint; payTo?: string; tx?: string };
};

export const USDC_ID: Record<Env, string> = { testnet: "0.0.429274", mainnet: "0.0.456858" };
export const FACILITATOR_URL: Record<Env, string> = {
  testnet: "https://api.testnet.blocky402.com",
  mainnet: "https://api.blocky402.com",
};
export const CAIP2: Record<Env, `hedera:${Env}`> = { testnet: "hedera:testnet", mainnet: "hedera:mainnet" };

const bazaar = {
  chat: declareDiscoveryExtension({
    bodyType: "json",
    input: { model: "nvidia/nemotron-3-super-120b", messages: [{ role: "user", content: "Say hi in 5 words." }] },
    inputSchema: {
      properties: { model: { type: "string" }, messages: { type: "array" }, max_tokens: { type: "integer" } },
      required: ["model", "messages"],
    },
    output: {
      example: {
        id: "chatcmpl-1",
        object: "chat.completion",
        model: "nvidia/nemotron-3-super-120b",
        choices: [{ index: 0, message: { role: "assistant", content: "Hi there, nice to meet you." }, finish_reason: "stop" }],
      },
    },
  }),
  images: declareDiscoveryExtension({
    bodyType: "json",
    input: { model: "zai/cogview-4", prompt: "a red apple on a wooden table", response_format: "b64_json" },
    inputSchema: {
      properties: { model: { type: "string" }, prompt: { type: "string" }, n: { type: "integer" }, size: { type: "string" }, response_format: { type: "string" } },
      required: ["model", "prompt"],
    },
    output: { example: { created: 1767225600, data: [{ b64_json: "<base64 image>" }] } },
  }),
  speech: declareDiscoveryExtension({
    bodyType: "json",
    input: { model: "elevenlabs/flash-v2.5", input: "Hello from Rhizo.", voice: "sarah", response_format: "mp3" },
    inputSchema: {
      properties: { model: { type: "string" }, input: { type: "string" }, voice: { type: "string" }, response_format: { type: "string" }, speed: { type: "number" } },
      required: ["model", "input"],
    },
    output: { example: { contentType: "audio/mpeg", body: "<binary audio bytes>" } },
  }),
  credits: declareDiscoveryExtension({
    bodyType: "json",
    input: { address: "0x1234567890AbcdEF1234567890aBcdef12345678", usd: 1 },
    inputSchema: {
      properties: { address: { type: "string" }, usd: { type: "number", minimum: 0.005, maximum: 5 } },
      required: ["address", "usd"],
    },
    output: {
      example: {
        address: "0x1234567890AbcdEF1234567890aBcdef12345678",
        usd: 1,
        credits: 1_000_000,
        messageHash: "<aleph message item_hash>",
        alephMessageUrl: "https://api2.aleph.im/api/v0/messages/<item_hash>",
        paymentTx: "<Base transaction of the LibertAI payment, or null>",
        note: "credits arrive on the address within a few minutes",
      },
    },
  }),
};

export type UpfrontSettlement = { network: Env; payer: string; txId: string; amountAtomic: bigint };

// Upfront payments settle before the handler, which gets no payment info from the middleware.
// The afterSettle hook stores the result under the signed payload, and the handler reads it back
// from the PAYMENT-SIGNATURE header it carries. Entries are taken once and expire.
const UPFRONT_TTL_MS = 10 * 60_000;
const upfront = new Map<string, UpfrontSettlement & { at: number }>();

function payloadKey(payload: unknown): string {
  return JSON.stringify(payload ?? null);
}

/** True for a shard.realm.num account id; false for an EVM-address or key alias, even one written only in digits. */
export function isNumericAccountId(id: string): boolean {
  try {
    const a = AccountId.fromString(id);
    return a.evmAddress == null && a.aliasKey == null && /^\d+\.\d+\.\d+$/.test(id);
  } catch {
    return false;
  }
}

/**
 * The Hedera transfer signed in a PAYMENT-SIGNATURE header: its transaction id (fee payer + validStart, the same
 * however the payload around it is encoded) and the one account it debits. Unverified until the payment middleware
 * accepted it; undefined unless the payload holds exactly such a transfer.
 */
export function hederaPaymentOf(paymentSignatureHeader: string | undefined): { txId: string; payer: string } | undefined {
  if (!paymentSignatureHeader) return undefined;
  try {
    const payload = decodePaymentSignatureHeader(paymentSignatureHeader).payload as { transaction?: unknown } | undefined;
    if (typeof payload?.transaction !== "string") return undefined;
    const tx = inspectHederaTransaction(payload.transaction);
    if (tx.hasNonTransferOperations) return undefined;
    const debited = new Set(
      [...tx.hbarTransfers, ...Object.values(tx.tokenTransfers).flat()].filter((t) => BigInt(t.amount) < 0n).map((t) => normalizeHederaAccountIdentifier(t.accountId)),
    );
    if (debited.size !== 1) return undefined;
    return { txId: tx.transactionId, payer: [...debited][0]! };
  } catch {
    return undefined;
  }
}

export function rememberUpfrontSettlement(payload: unknown, s: UpfrontSettlement): void {
  const now = Date.now();
  for (const [k, v] of upfront) if (now - v.at > UPFRONT_TTL_MS) upfront.delete(k);
  upfront.set(payloadKey(payload), { ...s, at: now });
}

export function takeUpfrontSettlement(paymentSignatureHeader: string | undefined): UpfrontSettlement | undefined {
  if (!paymentSignatureHeader) return undefined;
  let key: string;
  try {
    key = payloadKey(decodePaymentSignatureHeader(paymentSignatureHeader).payload);
  } catch {
    return undefined;
  }
  const hit = upfront.get(key);
  if (!hit) return undefined;
  upfront.delete(key);
  const { at: _, ...s } = hit;
  return s;
}

// The payer of a verified payment, for logs: the middleware hands the handler no verify result, so
// the afterVerify hook stores it under the signed payload like upfront settlements. Taken once, expires.
const verifiedPayers = new Map<string, { payer: string; at: number }>();

export function rememberVerifiedPayer(payload: unknown, payer: string): void {
  const now = Date.now();
  for (const [k, v] of verifiedPayers) if (now - v.at > UPFRONT_TTL_MS) verifiedPayers.delete(k);
  verifiedPayers.set(payloadKey(payload), { payer, at: now });
}

export function takeVerifiedPayer(paymentSignatureHeader: string | undefined): string | undefined {
  if (!paymentSignatureHeader) return undefined;
  let key: string;
  try {
    key = payloadKey(decodePaymentSignatureHeader(paymentSignatureHeader).payload);
  } catch {
    return undefined;
  }
  const hit = verifiedPayers.get(key);
  verifiedPayers.delete(key);
  return hit?.payer;
}

/** Extra field of an HBAR offer: the USD price (atomic USDC) its tinybar amount was converted from. */
export const USD_EXTRA = "usdAtomic";

export type SignedPayment = { asset: PaidAsset; nativeAtomic: bigint; usdAtomic: bigint };

/**
 * What the client signed for, from its PAYMENT-SIGNATURE header. Trustworthy only after the payment
 * middleware matched it against an offer (the match covers the USD extra of HBAR offers).
 */
export function signedPayment(paymentSignatureHeader: string | undefined): SignedPayment | undefined {
  if (!paymentSignatureHeader) return undefined;
  try {
    const accepted = decodePaymentSignatureHeader(paymentSignatureHeader).accepted;
    const amount = accepted?.amount;
    if (typeof amount !== "string" || !/^\d+$/.test(amount)) return undefined;
    if (accepted.asset !== HBAR_ASSET) return { asset: "USDC", nativeAtomic: BigInt(amount), usdAtomic: BigInt(amount) };
    const usd = accepted.extra?.[USD_EXTRA];
    if (typeof usd !== "string" || !/^\d+$/.test(usd)) return undefined;
    return { asset: "HBAR", nativeAtomic: BigInt(amount), usdAtomic: BigInt(usd) };
  } catch {
    return undefined;
  }
}

// res.locals keys set by the validation middleware in app.ts.
export type GatewayLocals = { body: GatewayBody; model: ModelSpec; requestId: string };

/** res.locals of a validated POST /compute/credits; its presence routes the request to the mainnet authorization middleware. */
export type CreditLocals = { creditOrder: { address: `0x${string}`; usd: number }; requestId: string };

/** The only network compute credits are sold on. */
export const CREDIT_NETWORK: Env = "mainnet";

/** Normalizes a body of any route; the route itself was checked against the model's kind by app.ts. */
export function normalizeAnyBody(raw: unknown, networks: Env | readonly Env[]): { body: GatewayBody; model: ModelSpec } {
  const id = (raw as { model?: unknown } | null)?.model;
  const model = typeof id === "string" ? findModel(id, networks) : undefined;
  const kind = model ? kindOf(model) : "chat";
  if (kind === "image") return normalizeImageBody(raw, networks);
  if (kind === "speech") return normalizeSpeechBody(raw, networks);
  return normalizeBody(raw, networks);
}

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

export const FACILITATOR_RETRY_MS = 60_000;

function envOfNetwork(network: string): Env | undefined {
  return NETWORK_ORDER.find((n) => CAIP2[n] === network);
}

// The facilitator reports a hollow payer only as a signature error. The hint replaces the 402
// error text; the verification outcome stays a failure. Facilitator verify rejections surface
// either as a thrown VerifyError (onVerifyFailure) or as an invalid result (afterVerify).
function registerHollowAccountHints(server: x402ResourceServer): void {
  const isHollow = createHollowChecker();
  const hint = async (network: string, payer: string | undefined): Promise<string | undefined> => {
    const env = envOfNetwork(network);
    return env && payer && (await isHollow(env, payer)) ? hollowAccountMessage(payer) : undefined;
  };
  server.onVerifyFailure(async ({ error, requirements }) => {
    const payer = (error as { payer?: string }).payer;
    if (error.name !== "VerifyError") return;
    const message = await hint(requirements.network, payer);
    if (message) return { recovered: true, result: { isValid: false, invalidReason: message, payer } };
  });
  server.onAfterVerify(async ({ result, requirements }) => {
    if (result.isValid) return;
    const message = await hint(requirements.network, result.payer);
    if (message) return { abort: true, reason: message };
  });
}

type Dispatch = { available: Env[]; bySet: Map<string, RequestHandler> };

export type PaymentFlow = "authorization" | "upfront";

// Metered models settle before the handler, so the upstream is only paid once the customer has paid.
export function flowFor(model: Pick<ModelSpec, "billing">): PaymentFlow {
  return model.billing === "metered" ? "upfront" : "authorization";
}

// One x402ResourceServer holds a facilitator client per network and routes verify/settle by the
// network of the matched requirement. Route options cannot be filtered per request, so one
// middleware per network subset is built and the model picks which one runs.
// initialize() clears the server's shared supported-kind maps, so a server is initialized exactly
// once, before any request reaches it; recovery builds a fresh server instead.
async function buildDispatchUnsafe(
  cfg: Config,
  configured: Env[],
  facilitators: Partial<Record<Env, FacilitatorClient>>,
  quote: Quote,
  hbarRate: HbarRateSource | undefined,
): Promise<Dispatch> {
  const server = new x402ResourceServer(
    configured.map((n) => facilitators[n] ?? new HTTPFacilitatorClient({ url: FACILITATOR_URL[n] })),
  );
  for (const n of configured) server.register(CAIP2[n], new ExactHederaScheme());
  server.registerExtension(bazaarResourceServerExtension);
  registerHollowAccountHints(server);
  server.onAfterVerify(async ({ result, paymentPayload }) => {
    if (result.isValid && result.payer) rememberVerifiedPayer(paymentPayload.payload, result.payer);
  });
  server.onAfterSettle(async ({ phase, result, paymentPayload, requirements }) => {
    const network = envOfNetwork(requirements.network);
    if (phase !== "before-handler" || !result.success || !network) return;
    rememberUpfrontSettlement(paymentPayload.payload, {
      network,
      payer: result.payer ?? "",
      txId: result.transaction,
      amountAtomic: BigInt(requirements.amount),
    });
  });
  try {
    await server.initialize();
  } catch (err) {
    log.error(`[x402] facilitator initialization failed: ${err instanceof Error ? err.message : "unknown error"}`);
    return { available: [], bySet: new Map() };
  }
  const available = configured.filter((n) => server.getSupportedKind(2, CAIP2[n], "exact") !== undefined);

  const bySet = new Map<string, RequestHandler>();
  const variants: PaidAsset[][] = hbarRate ? [["USDC"], ["USDC", "HBAR"]] : [["USDC"]];
  for (const set of subsets(available)) for (const flow of ["authorization", "upfront"] as const) for (const assets of variants) {
    // USDC offers come first: a client takes the first acceptable offer, so default clients pay USDC.
    const accepts = assets.flatMap((asset) =>
      set.map((n) => ({
        scheme: "exact",
        network: CAIP2[n],
        payTo: cfg.hedera[n]!.account,
        ...(flow === "upfront" ? { extra: { paymentFlow: "upfront" } } : {}),
        price: async (ctx: { adapter: { getBody?(): unknown } }) => {
          // The body was already validated and quoted by app.ts; normalizing again is idempotent.
          const { body, model } = normalizeAnyBody(ctx.adapter.getBody?.(), n);
          const usd = await quote(body, model, n);
          if (asset === "USDC") return { amount: usd.toString(), asset: USDC_ID[n] };
          // peek never fetches: the 402 and the paid retry convert at the same cached rate, so the
          // signed amount matches the offer. The dispatcher only picks this variant with a fresh rate.
          const rate = hbarRate!.peek();
          if (!rate) throw new Error("HBAR rate unavailable");
          return { amount: usdToTinybars(usd, rate).toString(), asset: HBAR_ASSET, extra: { [USD_EXTRA]: usd.toString() } };
        },
      })),
    );
    // Compute credits: authorization flow only (settled after the LibertAI purchase succeeds), mainnet only.
    const creditAccepts = assets.map((asset) => ({
      scheme: "exact",
      network: CAIP2[CREDIT_NETWORK],
      payTo: cfg.hedera[CREDIT_NETWORK]!.account,
      price: async (ctx: { adapter: { getBody?(): unknown } }) => {
        const order = parseCreditOrder(ctx.adapter.getBody?.());
        if ("error" in order) throw new Error(order.error);
        const usd = creditPriceAtomic(order.usd);
        if (asset === "USDC") return { amount: usd.toString(), asset: USDC_ID[CREDIT_NETWORK] };
        const rate = hbarRate!.peek();
        if (!rate) throw new Error("HBAR rate unavailable");
        return { amount: usdToTinybars(usd, rate).toString(), asset: HBAR_ASSET, extra: { [USD_EXTRA]: usd.toString() } };
      },
    }));
    const creditRoute: Record<string, RouteConfig> =
      flow === "authorization" && set.includes(CREDIT_NETWORK)
        ? {
            "POST /compute/credits": {
              accepts: creditAccepts,
              description: "Aleph Cloud compute credits delivered to any EVM address, charged only on success",
              extensions: bazaar.credits,
              mimeType: "application/json",
            },
          }
        : {};
    bySet.set(
      `${flow}:${assets.join("+")}:${set.join(",")}`,
      paymentMiddleware(
        {
          "POST /v1/chat/completions": { accepts, description: "OpenAI-compatible chat completion", extensions: bazaar.chat, mimeType: "application/json" },
          "POST /v1/images/generations": { accepts, description: "OpenAI-compatible image generation", extensions: bazaar.images, mimeType: "application/json" },
          "POST /v1/audio/speech": { accepts, description: "OpenAI-compatible text-to-speech", extensions: bazaar.speech, mimeType: "audio/mpeg" },
          ...creditRoute,
        },
        server,
        undefined,
        undefined,
        false,
      ),
    );
  }
  return { available, bySet };
}

// Any failure yields an empty dispatch so callers never crash or stop retrying.
async function buildDispatch(
  cfg: Config,
  configured: Env[],
  facilitators: Partial<Record<Env, FacilitatorClient>>,
  quote: Quote,
  hbarRate: HbarRateSource | undefined,
): Promise<Dispatch> {
  try {
    return await buildDispatchUnsafe(cfg, configured, facilitators, quote, hbarRate);
  } catch (err) {
    log.error(`[x402] building payment middleware failed: ${err instanceof Error ? err.message : "unknown error"}`);
    return { available: [], bySet: new Map() };
  }
}

// Never rejects for facilitator trouble: unavailable networks are not offered, and while any
// enabled network is missing a fresh dispatch is retried in the background.
export async function buildPaymentMiddleware(
  cfg: Config,
  facilitators: Partial<Record<Env, FacilitatorClient>> = {},
  quote: Quote = catalogQuote,
  /** Enables HBAR offers next to USDC while the rate is available. */
  hbarRate?: HbarRateSource,
): Promise<RequestHandler & { stop: () => void }> {
  const configured = networksWithAccount(cfg).sort((a, b) => NETWORK_ORDER.indexOf(a) - NETWORK_ORDER.indexOf(b));
  if (configured.length === 0) throw new Error("no enabled network has a Hedera account configured");

  let current = await buildDispatch(cfg, configured, facilitators, quote, hbarRate);
  for (const n of configured.filter((c) => !current.available.includes(c))) {
    log.warn(`[x402] ${CAIP2[n]} unavailable via ${FACILITATOR_URL[n]}; retrying every ${FACILITATOR_RETRY_MS / 1000}s`);
  }

  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  const schedule = () => {
    if (stopped || current.available.length === configured.length) return;
    timer = setTimeout(async () => {
      const fresh = await buildDispatch(cfg, configured, facilitators, quote, hbarRate);
      if (
        fresh.available.length > current.available.length &&
        current.available.every((n) => fresh.available.includes(n))
      ) {
        current = fresh;
        log.info(`[x402] networks available: ${fresh.available.join(", ")}`);
      }
      schedule();
    }, FACILITATOR_RETRY_MS);
    timer.unref();
  };
  schedule();

  const handler: RequestHandler = async (req, res, next) => {
    const { available, bySet } = current;
    const model = (res.locals as Partial<GatewayLocals>).model;
    const credit = (res.locals as Partial<CreditLocals>).creditOrder !== undefined;
    const set = credit ? available.filter((n) => n === CREDIT_NETWORK) : available.filter((n) => !model || model.networks.includes(n));
    // Without a fresh rate only USDC is offered, never a stale HBAR price.
    const assets = hbarRate && (await hbarRate.get()) ? "USDC+HBAR" : "USDC";
    const flow = !credit && model ? flowFor(model) : "authorization";
    const mw = bySet.get(`${flow}:${assets}:${set.join(",")}`);
    if (!mw) {
      if (credit) res.status(503).json({ error: "compute credits temporarily unavailable" });
      else res.status(503).json({ error: { message: "no payment network available for this model", type: "service_unavailable" } });
      return;
    }
    return mw(req, res, next);
  };
  return Object.assign(handler, {
    stop: () => {
      stopped = true;
      clearTimeout(timer);
    },
  });
}
