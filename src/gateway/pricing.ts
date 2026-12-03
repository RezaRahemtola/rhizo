import { getEncoding } from "js-tiktoken";
import { z } from "zod";
import type { Env } from "../config.js";
import { HttpError } from "./errors.js";
import { MARKUP_DEN, MARKUP_NUM, findModel, type ModelSpec } from "./models.js";

export type ChatBody = {
  model: string;
  messages: Array<{ role: string; content?: unknown; [k: string]: unknown }>;
  max_tokens?: number;
  stream?: boolean;
  [k: string]: unknown;
};

export type Usage = {
  prompt_tokens: number;
  completion_tokens: number;
  prompt_tokens_details?: { cached_tokens?: number };
};

const DEFAULT_MAX_TOKENS = 2048;
const MIN_MAX_TOKENS = 1024;
const CAP_MAX_TOKENS = 4096;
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
  if (!model.inputModalities.includes("image") && hasImageParts(data.messages)) {
    throw new HttpError(400, `model ${model.id} does not accept image input`);
  }
  const requested = data.max_tokens ?? DEFAULT_MAX_TOKENS;
  const max_tokens = Math.max(MIN_MAX_TOKENS, Math.min(requested, model.maxOutput, CAP_MAX_TOKENS));
  return { body: { ...data, max_tokens }, model };
}

function unitsToRhizoAtomic(units: number): bigint {
  const upstream = BigInt(Math.max(units, MIN_UNITS)) * 10n;
  return (upstream * MARKUP_NUM + MARKUP_DEN - 1n) / MARKUP_DEN;
}

let encoder: ReturnType<typeof getEncoding> | undefined;
function countTokens(text: string): number {
  encoder ??= getEncoding("cl100k_base");
  return encoder.encode(text).length;
}

export function quoteAtomic(body: ChatBody, model: ModelSpec): bigint {
  if (model.billing === "flat") return model.flatPriceAtomic ?? 0n;
  const inTokens = countTokens(JSON.stringify(body));
  const cost = inTokens * (model.inPrice ?? 0) + (body.max_tokens ?? DEFAULT_MAX_TOKENS) * (model.outPrice ?? 0);
  return unitsToRhizoAtomic(Math.round(cost * 1e5));
}

export function chargeAtomic(usage: Usage, model: ModelSpec): bigint {
  if (model.billing === "flat") return model.flatPriceAtomic ?? 0n;
  const inPrice = model.inPrice ?? 0;
  const cached = Math.min(usage.prompt_tokens_details?.cached_tokens ?? 0, usage.prompt_tokens);
  const cost =
    (usage.prompt_tokens - cached) * inPrice +
    cached * (model.cachedPrice ?? inPrice) +
    usage.completion_tokens * (model.outPrice ?? 0);
  return unitsToRhizoAtomic(Math.round(cost * 1e5));
}

export function refundAtomic(paid: bigint, charge: bigint, refundFee: bigint): bigint {
  const net = paid - charge - refundFee;
  return net > 0n ? net : 0n;
}
