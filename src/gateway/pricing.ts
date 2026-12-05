import { getEncoding } from "js-tiktoken";
import { z } from "zod";
import type { Env } from "../config.js";
import { HttpError, delistedError } from "./errors.js";
import { catalogImageCostAtomic, type ImageBody } from "./images.js";
import { FIXED_FEE_ATOMIC, FLAT_PRICE_ATOMIC, MARKUP_DEN, MARKUP_NUM, billedOnMaxTokens, findModel, kindOf, priceAtomic, wrongRoute, type ModelSpec } from "./models.js";
import { catalogSpeechCostAtomic, type SpeechBody } from "./speech.js";

export { markupAtomic, priceAtomic } from "./models.js";

export type ChatBody = {
  model: string;
  messages: Array<{ role: string; content?: unknown; [k: string]: unknown }>;
  max_tokens?: number;
  stream?: boolean;
  [k: string]: unknown;
};

/** A validated request body of any route. */
export type GatewayBody = ChatBody | ImageBody | SpeechBody;

export type Usage = {
  prompt_tokens: number;
  completion_tokens: number;
  prompt_tokens_details?: { cached_tokens?: number };
};

const DEFAULT_MAX_TOKENS = 2048;
const MIN_MAX_TOKENS = 1024;
const CAP_MAX_TOKENS = 4096;
/** Sent when the customer omits max_tokens on a max_tokens-billed model; the upstream's own default is larger. */
export const MAX_TOKENS_BILLED_DEFAULT = 4096;
// Cost is tracked in units of 1e-5 USD; 1 unit = 10 atomic USDC.
const MIN_UNITS = 500;

const bodySchema = z
  .object({
    model: z.string().min(1),
    messages: z.array(z.object({ role: z.string() }).passthrough()).min(1),
    max_tokens: z.number().int().positive().optional(),
    stream: z.boolean().optional(),
  })
  .passthrough();

function hasImageParts(messages: ChatBody["messages"]): boolean {
  return messages.some(
    (m) =>
      Array.isArray(m.content) &&
      m.content.some((p) => typeof p === "object" && p !== null && (p as { type?: unknown }).type === "image_url"),
  );
}

export function normalizeBody(raw: unknown, networks: Env | readonly Env[]): { body: ChatBody; model: ModelSpec } {
  const parsed = bodySchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue?.path.join(".") ?? "";
    throw new HttpError(400, `invalid request${path ? ` at ${path}` : ""}: ${issue?.message ?? "bad body"}`);
  }
  const data = parsed.data as ChatBody;
  if (data.stream) throw new HttpError(400, "streaming not supported yet");
  const model = findModel(data.model, networks);
  if (!model) throw new HttpError(400, `unknown model: ${data.model}`);
  if (model.delisted) throw delistedError(model.id);
  if (kindOf(model) !== "chat") throw new HttpError(400, wrongRoute(model));
  if (!model.inputModalities.includes("image") && hasImageParts(data.messages)) {
    throw new HttpError(400, `model ${model.id} does not accept image input`);
  }
  if ((data.tools !== undefined || data.tool_choice !== undefined) && !model.supportedParameters.includes("tools")) {
    throw new HttpError(400, `model ${model.id} does not support tool calling`);
  }
  // The upstream quote of a max_tokens-billed model depends on max_tokens, so it is always sent and
  // the customer's value is kept: lowering it is how they pay less.
  const max_tokens = billedOnMaxTokens(model)
    ? Math.min(data.max_tokens ?? MAX_TOKENS_BILLED_DEFAULT, model.maxOutput)
    : Math.max(MIN_MAX_TOKENS, Math.min(data.max_tokens ?? DEFAULT_MAX_TOKENS, model.maxOutput, CAP_MAX_TOKENS));
  return { body: { ...data, max_tokens }, model };
}

/** Most the upstream may take so that priceAtomic(it) stays within what the customer paid. */
export function maxUpstreamFor(paidAtomic: bigint): bigint {
  const byMarkup = (paidAtomic * MARKUP_DEN) / MARKUP_NUM;
  const byFee = paidAtomic - FIXED_FEE_ATOMIC;
  const max = byMarkup < byFee ? byMarkup : byFee;
  return max > 0n ? max : 0n;
}

/** charge = priceAtomic(cost) capped at paid; refund is the rest. */
export function settleAmounts(paidAtomic: bigint, upstreamCostAtomic: bigint): { chargeAtomic: bigint; refundAtomic: bigint } {
  const price = priceAtomic(upstreamCostAtomic);
  const chargeAtomic = price < paidAtomic ? price : paidAtomic;
  return { chargeAtomic, refundAtomic: paidAtomic - chargeAtomic };
}

/** A failed call after settlement keeps only the fixed fee (capped at paid). */
export function failureAmounts(paidAtomic: bigint): { chargeAtomic: bigint; refundAtomic: bigint } {
  const chargeAtomic = FIXED_FEE_ATOMIC < paidAtomic ? FIXED_FEE_ATOMIC : paidAtomic;
  return { chargeAtomic, refundAtomic: paidAtomic - chargeAtomic };
}

function unitsToRhizoAtomic(units: number): bigint {
  return priceAtomic(BigInt(Math.max(units, MIN_UNITS)) * 10n);
}

let encoder: ReturnType<typeof getEncoding> | undefined;
function countTokens(text: string): number {
  encoder ??= getEncoding("cl100k_base");
  return encoder.encode(text).length;
}

export function quoteAtomic(body: GatewayBody, model: ModelSpec, env: Env): bigint {
  if (model.billing === "flat") return FLAT_PRICE_ATOMIC[env];
  if (kindOf(model) === "image") return priceAtomic(catalogImageCostAtomic(body as ImageBody, model));
  if (kindOf(model) === "speech") return priceAtomic(catalogSpeechCostAtomic(body as SpeechBody, model));
  body = body as ChatBody;
  const inTokens = countTokens(JSON.stringify(body));
  const cost = inTokens * (model.inPrice ?? 0) + (body.max_tokens ?? DEFAULT_MAX_TOKENS) * (model.outPrice ?? 0);
  return unitsToRhizoAtomic(Math.round(cost * 1e5));
}

// Non-finite or negative token counts count as 0.
function tokens(n: unknown): number {
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0;
}

function usageUnits(usage: Usage, model: ModelSpec): number {
  const prompt = tokens(usage?.prompt_tokens);
  const cached = Math.min(tokens(usage?.prompt_tokens_details?.cached_tokens), prompt);
  const inPrice = model.inPrice ?? 0;
  const cost =
    (prompt - cached) * inPrice + cached * (model.cachedPrice ?? inPrice) + tokens(usage?.completion_tokens) * (model.outPrice ?? 0);
  return Math.round(cost * 1e5);
}

/**
 * LibertAI's charge for a call: cost rounded to 5 decimals, $0.005 floor, capped at the authorized amount.
 * Prices must be LibertAI's own, by the resolved model id.
 */
export function usageCostAtomic(usage: Usage, model: ModelSpec, authorizedAtomic: bigint): bigint {
  const atomic = BigInt(Math.max(usageUnits(usage, model), MIN_UNITS)) * 10n;
  return atomic < authorizedAtomic ? atomic : authorizedAtomic;
}

export function chargeAtomic(usage: Usage, model: ModelSpec, env: Env): bigint {
  if (model.billing === "flat") return FLAT_PRICE_ATOMIC[env];
  return unitsToRhizoAtomic(usageUnits(usage, model));
}
