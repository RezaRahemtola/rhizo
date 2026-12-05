import { z } from "zod";
import type { Env } from "../config.js";
import { HttpError, delistedError } from "./errors.js";
import { findModel, kindOf, speechCostAtomic, wrongRoute, type ModelSpec, type SpeechFormat } from "./models.js";

/** A validated speech request; equal requests quote equal. */
export type SpeechBody = {
  model: string;
  input: string;
  response_format: SpeechFormat;
  voice?: string;
  speed?: number;
};

const KNOWN = new Set(["model", "input", "voice", "response_format", "speed", "user"]);

const bodySchema = z
  .object({
    model: z.string().min(1),
    input: z.string().refine((s) => s.trim().length > 0, "input is empty"),
    voice: z.string().min(1).optional(),
    response_format: z.string().optional(),
    speed: z.number().finite().optional(),
    user: z.string().optional(),
  })
  .passthrough();

export function normalizeSpeechBody(raw: unknown, networks: Env | readonly Env[]): { body: SpeechBody; model: ModelSpec } {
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
  const sp = model.speech;
  if (kindOf(model) !== "speech" || !sp) throw new HttpError(400, wrongRoute(model));
  const extra = Object.keys(data).filter((k) => !KNOWN.has(k));
  if (extra.length > 0) throw new HttpError(400, `parameter ${extra[0]} is not supported for model ${model.id}`);
  if (data.input.length > sp.maxChars) {
    throw new HttpError(400, `input is ${data.input.length} characters, model ${model.id} takes at most ${sp.maxChars}`);
  }
  if (data.voice !== undefined) {
    if (sp.voices.length === 0) throw new HttpError(400, `model ${model.id} has no voice choice, omit voice`);
    if (!sp.voices.includes(data.voice)) {
      throw new HttpError(400, `voice ${data.voice} is not available for model ${model.id}, see GET /v1/models`);
    }
  }
  const format = (data.response_format ?? sp.formats[0]!) as SpeechFormat;
  if (!sp.formats.includes(format)) {
    throw new HttpError(400, `response_format ${format} is not supported for model ${model.id}, use ${sp.formats.join(", ")}`);
  }
  if (data.speed !== undefined) {
    if (!sp.speed) throw new HttpError(400, `model ${model.id} does not support speed`);
    if (data.speed < sp.speed[0] || data.speed > sp.speed[1]) {
      throw new HttpError(400, `speed must be between ${sp.speed[0]} and ${sp.speed[1]} for model ${model.id}`);
    }
  }
  return {
    body: {
      model: data.model,
      input: data.input,
      response_format: format,
      ...(data.voice !== undefined ? { voice: data.voice } : {}),
      ...(data.speed !== undefined ? { speed: data.speed } : {}),
    },
    model,
  };
}

export function upstreamSpeechBody(model: ModelSpec, body: SpeechBody): Record<string, unknown> {
  return { ...body, model: model.upstreamId };
}

/** Upstream cost from the catalog prices; the live quote comes from the upstream's 402. */
export function catalogSpeechCostAtomic(body: SpeechBody, model: ModelSpec): bigint {
  return model.speech ? speechCostAtomic(model.speech, body.input.length) : 0n;
}

const CONTENT_TYPES: Record<SpeechFormat, string> = {
  mp3: "audio/mpeg",
  opus: "audio/ogg",
  pcm: "audio/pcm",
  wav: "audio/wav",
};

export const contentTypeOf = (format: SpeechFormat): string => CONTENT_TYPES[format];

const MAX_AUDIO_BYTES = 50 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 60_000;

/** The audio of a JSON answer (BlockRun's `{ url }`), or undefined when it has none. */
export function audioUrlOf(json: any): string | undefined {
  const url = json?.url ?? json?.audio_url ?? json?.data?.[0]?.url;
  return typeof url === "string" && /^https:\/\//.test(url) ? url : undefined;
}

/** A data: URL or base64 field in a JSON answer, decoded. */
export function inlineAudioOf(json: any): Uint8Array | undefined {
  const b64 = json?.b64_json ?? json?.audio ?? json?.data?.[0]?.b64_json;
  if (typeof b64 === "string" && b64.length > 0) return Buffer.from(b64, "base64");
  const url = json?.url ?? json?.data?.[0]?.url;
  if (typeof url === "string" && url.startsWith("data:")) {
    const comma = url.indexOf(",");
    if (comma > 0 && url.slice(0, comma).endsWith(";base64")) return Buffer.from(url.slice(comma + 1), "base64");
  }
  return undefined;
}

export async function fetchAudio(url: string, fetchImpl: typeof fetch): Promise<{ bytes: Uint8Array; contentType?: string }> {
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`audio fetch returned ${res.status}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.length === 0 || bytes.length > MAX_AUDIO_BYTES) throw new Error(`audio fetch returned ${bytes.length} bytes`);
  return { bytes, contentType: res.headers.get("content-type") ?? undefined };
}

/** The upstream's content type when it names audio, else the one of the requested format. */
export function audioContentType(upstream: string | null | undefined, format: SpeechFormat): string {
  const type = upstream?.split(";")[0]?.trim().toLowerCase();
  return type && type.startsWith("audio/") ? type : contentTypeOf(format);
}
