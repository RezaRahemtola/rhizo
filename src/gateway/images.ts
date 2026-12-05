import { z } from "zod";
import type { Env } from "../config.js";
import { HttpError, delistedError } from "./errors.js";
import { MAX_IMAGES, MAX_PROMPT_CHARS, findModel, imageCostAtomic, kindOf, wrongRoute, type ImageFormat, type ModelSpec } from "./models.js";
import { log } from "../log.js";

/** A validated image request; every field is set, so equal requests quote equal. */
export type ImageBody = {
  model: string;
  prompt: string;
  n: number;
  size: string;
  response_format: ImageFormat;
};

const KNOWN = new Set(["model", "prompt", "n", "size", "response_format", "user"]);

const bodySchema = z
  .object({
    model: z.string().min(1),
    prompt: z.string().trim().min(1).max(MAX_PROMPT_CHARS),
    n: z.number().int().min(1).max(MAX_IMAGES).optional(),
    size: z.string().optional(),
    response_format: z.enum(["url", "b64_json"]).optional(),
    user: z.string().optional(),
  })
  .passthrough();

export function normalizeImageBody(raw: unknown, networks: Env | readonly Env[]): { body: ImageBody; model: ModelSpec } {
  const parsed = bodySchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue?.path.join(".") ?? "";
    throw new HttpError(400, `invalid request${path ? ` at ${path}` : ""}: ${issue?.message ?? "bad body"}`);
  }
  const data = parsed.data;
  const model = findModel(data.model, networks);
  if (!model) throw new HttpError(400, `unknown model: ${data.model}`);
  if (model.delisted) throw delistedError(model.id);
  if (kindOf(model) !== "image" || !model.image) {
    throw new HttpError(400, wrongRoute(model));
  }
  const extra = Object.keys(data).filter((k) => !KNOWN.has(k));
  if (extra.length > 0) throw new HttpError(400, `parameter ${extra[0]} is not supported for model ${model.id}`);
  const size = data.size ?? model.image.defaultSize;
  if (!(size in model.image.sizes)) {
    throw new HttpError(400, `size ${size} is not supported for model ${model.id}, use one of ${Object.keys(model.image.sizes).join(", ")}`);
  }
  const format = data.response_format ?? model.image.formats[0]!;
  if (!model.image.formats.includes(format)) {
    throw new HttpError(400, `response_format ${format} is not supported for model ${model.id}, use ${model.image.formats.join(" or ")}`);
  }
  return { body: { model: data.model, prompt: data.prompt, n: data.n ?? 1, size, response_format: format }, model };
}

/** The upstream body; `response_format` stays with Rhizo, which converts the upstream's answer. */
export function upstreamImageBody(model: ModelSpec, body: ImageBody): Record<string, unknown> {
  return { model: model.upstreamId, prompt: body.prompt, n: body.n, ...(model.image?.sendsSize ? { size: body.size } : {}) };
}

/** Upstream cost from the catalog prices; the live quote comes from the upstream's 402. */
export function catalogImageCostAtomic(body: ImageBody, model: ModelSpec): bigint {
  return model.image ? imageCostAtomic(model.image, body.size, body.n) : 0n;
}

export type ImageItem = { url?: string; b64_json?: string; revised_prompt?: string };

/** True when the upstream answered with `n` usable images. */
export function imagesOf(json: any, n: number): ImageItem[] | undefined {
  const data = json?.data;
  if (!Array.isArray(data) || data.length < n) return undefined;
  const items: ImageItem[] = [];
  for (const d of data) {
    if (typeof d?.b64_json === "string" && d.b64_json) items.push({ b64_json: d.b64_json });
    else if (typeof d?.url === "string" && /^https:\/\//.test(d.url)) items.push({ url: d.url });
    else return undefined;
    if (typeof d.revised_prompt === "string") items[items.length - 1]!.revised_prompt = d.revised_prompt;
  }
  return items;
}

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 30_000;

async function fetchBase64(url: string, fetchImpl: typeof fetch): Promise<string> {
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`image fetch returned ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length === 0 || buf.length > MAX_IMAGE_BYTES) throw new Error(`image fetch returned ${buf.length} bytes`);
  return buf.toString("base64");
}

/**
 * The OpenAI images response in the requested format. A URL that cannot be fetched for `b64_json`
 * is returned as `url`: the image is paid for either way.
 */
export async function toOpenAiImages(
  items: ImageItem[],
  format: ImageFormat,
  created: number,
  fetchImpl: typeof fetch = fetch,
): Promise<{ created: number; data: ImageItem[] }> {
  const data = await Promise.all(
    items.map(async (item) => {
      if (format === "url" || item.b64_json || !item.url) return item;
      try {
        const { url, ...rest } = item;
        return { ...rest, b64_json: await fetchBase64(url, fetchImpl) };
      } catch (err) {
        log.warn(`[images] b64_json conversion failed, returning the url: ${err instanceof Error ? err.message : "unknown error"}`);
        return item;
      }
    }),
  );
  return { created, data };
}
