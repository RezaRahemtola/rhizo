import type { Env } from "../config.js";
import { HBAR_MARGIN_BPS } from "./hbar.js";

export type ModelKind = "chat" | "image" | "speech";
export type ImageFormat = "url" | "b64_json";
export type SpeechFormat = "mp3" | "opus" | "pcm" | "wav";

/** Upstream prices of an image model, USD. */
export type ImageSpec = {
  /** Per image, by size; the keys are the accepted sizes. */
  sizes: Record<string, number>;
  defaultSize: string;
  /** Per request, whatever `n`. */
  requestFee: number;
  /** Formats Rhizo can return; the first is the default. */
  formats: ImageFormat[];
  /** Upstream accepts `size` (LibertAI's is unverified, so it is not sent). */
  sendsSize: boolean;
};

/** Upstream prices and limits of a text-to-speech model, USD. */
export type SpeechSpec = {
  per1kChars: number;
  /** Per request, whatever the length. */
  requestFee: number;
  /** Least the upstream charges for a request, fee included. */
  minCharge: number;
  /** Most the upstream charges for a request, fee included. */
  maxCharge?: number;
  /** In UTF-16 code units (JS string length), as BlockRun counts them. */
  maxChars: number;
  /** Accepted `voice` values. Empty: `voice` is refused and the upstream default is used. */
  voices: string[];
  /** Formats Rhizo accepts; the first is the default. */
  formats: SpeechFormat[];
  /** Inclusive `speed` range; absent means `speed` is refused. */
  speed?: [number, number];
};

// Prices are USD per token as the upstream bills them.
export type ModelSpec = {
  id: string;
  /** Absent means chat. */
  kind?: ModelKind;
  /** Present exactly when kind is "image". */
  image?: ImageSpec;
  /** Present exactly when kind is "speech". */
  speech?: SpeechSpec;
  name: string;
  upstream: "blockrun" | "libertai";
  upstreamId: string;
  billing: "flat" | "metered";
  /**
   * How the upstream bills a metered call. `usage`: x402 `upto`, charged for the tokens used.
   * `max_tokens`: x402 `exact`, a quote sized by the input and max_tokens, never refunded.
   */
  upstreamBilling?: "usage" | "max_tokens";
  inPrice?: number;
  outPrice?: number;
  cachedPrice?: number;
  contextLength: number;
  maxOutput: number;
  networks: Env[];
  inputModalities: Array<"text" | "image">;
  supportedParameters: string[];
  description: string;
  /** Typical latency is far above the other models. */
  slow?: boolean;
  /** False while the upstream's own catalog marks the model unavailable; absent means not known to be limited. */
  available?: boolean;
  /** True while the upstream's latest successfully read catalog omits the model; delisted models are neither listed nor served. */
  delisted?: boolean;
  /** Other `model` values the upstream returns for this model, matched as is or followed by a `-YYYYMMDD` or `-YYYY-MM-DD` date. */
  servedPrefixes?: string[];
};

// The single markup applied to upstream costs, in pricing and in the published per-token prices.
export const MARKUP_NUM = 120n;
export const MARKUP_DEN = 100n;
export const MARKUP = Number(MARKUP_NUM) / Number(MARKUP_DEN);
/** Minimum margin per metered request; covers the refund transfer and the HCS message. */
export const FIXED_FEE_ATOMIC = 3000n;
/** Price of one request to a flat (free upstream) model, per network. */
export const FLAT_PRICE_ATOMIC: Record<Env, bigint> = { testnet: 3000n, mainnet: 3000n };

/** ceil(upstream * markup). */
export function markupAtomic(upstreamAtomic: bigint): bigint {
  return (upstreamAtomic * MARKUP_NUM + MARKUP_DEN - 1n) / MARKUP_DEN;
}

/** Customer price for an upstream amount: the markup, but at least the fixed fee on top. */
export function priceAtomic(upstreamAtomic: bigint): bigint {
  const marked = markupAtomic(upstreamAtomic);
  const fixed = upstreamAtomic + FIXED_FEE_ATOMIC;
  return marked > fixed ? marked : fixed;
}

const usdString = (atomic: bigint) => (Number(atomic) / 1e6).toString();

const NO_TOOL_PARAMS = ["max_tokens", "temperature", "top_p", "stop"];
const BASE_PARAMS = [...NO_TOOL_PARAMS, "tools", "tool_choice"];

type Caps = Pick<ModelSpec, "inputModalities" | "supportedParameters" | "description" | "slow">;

function free(id: string, name: string, contextLength: number, caps: Caps, maxOutput = 16384): ModelSpec {
  return {
    id,
    name,
    upstream: "blockrun",
    upstreamId: id,
    billing: "flat",
    contextLength,
    maxOutput,
    networks: ["testnet", "mainnet"],
    ...caps,
  };
}

// Prices are USD per token; catalog-sync refreshes them from the upstream lists.
function paid(
  upstream: ModelSpec["upstream"],
  id: string,
  upstreamId: string,
  name: string,
  spec: Pick<ModelSpec, "inPrice" | "outPrice" | "cachedPrice" | "contextLength" | "maxOutput" | "servedPrefixes" | "upstreamBilling"> & Caps,
): ModelSpec {
  return { id, name, upstream, upstreamId, billing: "metered", upstreamBilling: "usage", networks: ["mainnet"], ...spec };
}

export const MAX_IMAGES = 4;
export const MAX_PROMPT_CHARS = 4000;
const IMAGE_PARAMS = ["prompt", "n", "size", "response_format"];

const BLOCKRUN_IMAGE_FEE = 0.001;

/** Sizes of a model that accepts 1024x1024 only. */
const square = (usd: number): Record<string, number> => ({ "1024x1024": usd });

function image(
  upstream: ModelSpec["upstream"],
  id: string,
  upstreamId: string,
  name: string,
  spec: Omit<ImageSpec, "defaultSize" | "requestFee" | "formats" | "sendsSize"> & Partial<ImageSpec> & { description: string; slow?: boolean },
): ModelSpec {
  const { description, slow, ...img } = spec;
  return {
    id,
    name,
    kind: "image",
    upstream,
    upstreamId,
    billing: "metered",
    contextLength: 0,
    maxOutput: 0,
    networks: ["mainnet"],
    inputModalities: ["text"],
    supportedParameters: IMAGE_PARAMS,
    description,
    ...(slow ? { slow } : {}),
    image: {
      defaultSize: "1024x1024",
      requestFee: upstream === "blockrun" ? BLOCKRUN_IMAGE_FEE : 0,
      formats: upstream === "blockrun" ? ["url", "b64_json"] : ["b64_json"],
      sendsSize: upstream === "blockrun",
      ...img,
    },
  };
}

export const usdToAtomic = (usd: number): bigint => BigInt(Math.round(usd * 1e6));

const SPEECH_PARAMS = ["input", "voice", "response_format", "speed"];

const ELEVENLABS_ALIASES = ["sarah", "george", "laura", "charlie", "river", "roger", "callum", "harry"];
// Premade voices from BlockRun's GET /v1/audio/voices; professional clones are left out.
const ELEVENLABS_VOICE_IDS = [
  "CwhRBWXzGAHq8TQ4Fs17", "EXAVITQu4vr4xnSDxMaL", "FGY2WhTYpPnrIDTdsKH5", "IKne3meq5aSn9XLyUdCD", "JBFqnCBsd6RMkjVDRZzb",
  "N2lVS1w4EtoT3dr4eOWO", "SAz9YHcvj6GT2YYXdXww", "SOYHLrjzK2X1ezoPC6cr", "TX3LPaxmHKxFdv7VOQHJ", "Xb7hH8MSUJpSbSDYk0k2",
  "XrExE9yKIg1WjnnlVkGX", "bIHbv24MWmeRgasZH58o", "cgSgspJ2msm6clMCkdW9", "cjVigY5qzO86Huf0OWal", "hpp4J3VqNfWAUOO0d1Us",
  "iP95p4xoKVk53GoZ742B", "nPczCjzI2devNBz1zQrb", "onwK4e9ZLuTAKqWW03F9", "pFZP5JQG7iQjIQuC4Bku", "pNInz6obpgDQGcFmaJgB",
  "pqHfZKP75CvOlQylNhV4",
];

function speech(
  upstream: ModelSpec["upstream"],
  id: string,
  upstreamId: string,
  name: string,
  spec: SpeechSpec & { description: string; slow?: boolean },
): ModelSpec {
  const { description, slow, ...sp } = spec;
  return {
    id,
    name,
    kind: "speech",
    upstream,
    upstreamId,
    billing: "metered",
    contextLength: 0,
    maxOutput: 0,
    networks: ["mainnet"],
    inputModalities: ["text"],
    supportedParameters: SPEECH_PARAMS.filter((p) => (p === "voice" ? sp.voices.length > 0 : p === "speed" ? !!sp.speed : true)),
    description,
    ...(slow ? { slow } : {}),
    speech: sp,
  };
}

const elevenlabs = (per1kChars: number, maxChars: number): SpeechSpec => ({
  per1kChars,
  requestFee: 0.001,
  minCharge: 0.002,
  maxChars,
  voices: [...ELEVENLABS_ALIASES, ...ELEVENLABS_VOICE_IDS],
  formats: ["mp3", "opus", "pcm", "wav"],
  speed: [0.7, 1.2],
});

/** Every speech model Rhizo can serve; only the ids in ENABLED_SPEECH are listed and accepted. */
export const SPEECH_MODELS: ModelSpec[] = [
  speech("blockrun", "elevenlabs/flash-v2.5", "elevenlabs/flash-v2.5", "ElevenLabs Flash v2.5", {
    ...elevenlabs(0.04, 40_000),
    description: "ElevenLabs' ultra-low-latency speech for real-time voice agents, 32 languages.",
  }),
  speech("blockrun", "elevenlabs/multilingual-v2", "elevenlabs/multilingual-v2", "ElevenLabs Multilingual v2", {
    ...elevenlabs(0.08, 10_000),
    description: "ElevenLabs' most consistent voice for long-form narration, audiobooks and voiceover, 29 languages.",
  }),
  speech("blockrun", "elevenlabs/v3", "elevenlabs/v3", "ElevenLabs v3", {
    ...elevenlabs(0.08, 5_000),
    description: "ElevenLabs' most expressive model, with a wide emotional range, 70+ languages.",
  }),
  speech("blockrun", "bytedance/seed-audio-1.0", "bytedance/seed-audio-1.0", "Seed Audio 1.0", {
    per1kChars: 0.315,
    requestFee: 0.001,
    minCharge: 0.002,
    // 120 s of audio at $0.003/s, plus the fee.
    maxCharge: 0.361,
    maxChars: 3_000,
    voices: [],
    formats: ["mp3", "wav"],
    description: "ByteDance's prompt-directed audio: describe the voice, emotion and staging in the input. Up to 120 s of audio.",
    slow: true,
  }),
  speech("libertai", "hexgrad/kokoro-82m", "kokoro-82m", "Kokoro 82M", {
    per1kChars: 0.0007,
    requestFee: 0,
    minCharge: 0.005,
    // LibertAI has no limit; this keeps a call well within the timeout.
    maxChars: 5_000,
    voices: [],
    formats: ["wav"],
    description: "Hexgrad's open Kokoro 82M, small and cheap. Default voice, WAV only.",
  }),
];

/** Speech models live in the catalog. Add an id only after a real paid call to it succeeded (data/scratch/tts-verify.mts). */
export const ENABLED_SPEECH: ReadonlySet<string> = new Set<string>(["elevenlabs/flash-v2.5", "elevenlabs/multilingual-v2", "elevenlabs/v3", "bytedance/seed-audio-1.0", "hexgrad/kokoro-82m"]);

/** Upstream cost of `n` images of `size`, atomic USDC: what the upstream's 402 asks. */
export function imageCostAtomic(spec: ImageSpec, size: string, n: number): bigint {
  return usdToAtomic(spec.sizes[size] ?? 0) * BigInt(n) + usdToAtomic(spec.requestFee);
}

/** Upstream cost of speaking `chars` characters, atomic USDC: what the upstream's 402 asks. */
export function speechCostAtomic(spec: SpeechSpec, chars: number): bigint {
  const cost = BigInt(Math.round(chars * spec.per1kChars * 1000)) + usdToAtomic(spec.requestFee);
  const min = usdToAtomic(spec.minCharge);
  const capped = spec.maxCharge !== undefined && cost > usdToAtomic(spec.maxCharge) ? usdToAtomic(spec.maxCharge) : cost;
  return capped > min ? capped : min;
}

export const kindOf = (m: Pick<ModelSpec, "kind">): ModelKind => m.kind ?? "chat";

export const ROUTE_OF: Record<ModelKind, string> = {
  chat: "/v1/chat/completions",
  image: "/v1/images/generations",
  speech: "/v1/audio/speech",
};

/** The 400 message for a model sent to another kind's route. */
export const wrongRoute = (m: ModelSpec): string => `model ${m.id} is a ${kindOf(m)} model, use POST ${ROUTE_OF[kindOf(m)]}`;

export function billedOnMaxTokens(m: Pick<ModelSpec, "billing" | "upstreamBilling">): boolean {
  return m.billing === "metered" && m.upstreamBilling === "max_tokens";
}

export const MODELS: ModelSpec[] = [
  free("nvidia/nemotron-3-super-120b", "Nemotron 3.5 Super 120B", 131072, {
    inputModalities: ["text", "image"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "120B reasoning model with text and image input and tool calling.",
  }),
  free("nvidia/nemotron-3.5-bolt", "Nemotron 3.5 Bolt", 131072, {
    inputModalities: ["text", "image"],
    supportedParameters: BASE_PARAMS,
    description: "Fast general model for chat, vision and coding with tool calling.",
  }),
  free("nvidia/minimax-m3.1-flash", "MiniMax M3.1 Flash", 1048576, {
    inputModalities: ["text"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "Text-only reasoning model with a 1M token context window and tool calling.",
    slow: true,
  }),
  free("poolside/laguna-xs-2.1", "Poolside Laguna XS 2.1", 131072, {
    inputModalities: ["text"],
    supportedParameters: BASE_PARAMS,
    description: "Text-only coding model with tool calling.",
  }),
  free("stepfun/step-5-preview", "Step 5 Preview", 1048576, {
    inputModalities: ["text", "image"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "Reasoning model with text and image input, tool calling and a 1M token context window.",
  }, 32768),
  free("nvidia/nemotron-3.5-lightning", "Nemotron 3.5 Lightning", 1000000, {
    inputModalities: ["text"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "Text-only reasoning model with a 1M token context window and tool calling.",
  }),
  free("thinkingmachines/inkling-2-small", "Inkling 2 Small", 1048576, {
    inputModalities: ["text", "image"],
    supportedParameters: [...NO_TOOL_PARAMS, "reasoning"],
    description: "Small fast reasoning model with text and image input and a 1M token context window.",
  }, 32768),
  free("nvidia/nemotron-3-ultra-550b", "Nemotron 3 Ultra 550B", 1000000, {
    inputModalities: ["text"],
    supportedParameters: [...NO_TOOL_PARAMS, "reasoning"],
    description: "Text-only 550B reasoning model with a 1M token context window.",
  }),
  free("nvidia/nemotron-3-nano-omni-30b-a3b-reasoning", "Nemotron 3 Nano Omni 30B", 256000, {
    inputModalities: ["text", "image"],
    supportedParameters: [...NO_TOOL_PARAMS, "reasoning"],
    description: "Multimodal reasoning model with text and image input.",
  }),
  paid("libertai", "zai/glm-5.3-flash", "glm-5.3-flash", "GLM-5.3 Flash", {
    inPrice: 1.5e-7,
    outPrice: 5e-7,
    cachedPrice: 3e-8,
    contextLength: 524288,
    maxOutput: 32768,
    inputModalities: ["text", "image"],
    supportedParameters: BASE_PARAMS,
    description: "Fast open model with text and image input and tool calling.",
  }),
  paid("libertai", "qwen/qwen3.8-27b", "qwen3.8-27b", "Qwen3.8 27B", {
    inPrice: 1.5e-7,
    outPrice: 5e-7,
    contextLength: 262144,
    maxOutput: 32768,
    inputModalities: ["text", "image"],
    supportedParameters: BASE_PARAMS,
    description: "Dense open model with text and image input and tool calling.",
  }),
  paid("libertai", "qwen/qwen3.6-35b-a3b", "qwen3.6-35b-a3b", "Qwen3.6 35B A3B", {
    inPrice: 1.5e-7,
    outPrice: 5e-7,
    contextLength: 262144,
    maxOutput: 32768,
    inputModalities: ["text"],
    supportedParameters: BASE_PARAMS,
    description: "Mixture-of-experts open model with tool calling.",
  }),
  paid("blockrun", "anthropic/claude-haiku-4.5", "anthropic/claude-haiku-4.5", "Claude Haiku 4.5", {
    inPrice: 1e-6,
    outPrice: 5e-6,
    cachedPrice: 1e-7,
    contextLength: 200000,
    maxOutput: 64000,
    servedPrefixes: ["claude-haiku-4-5"],
    inputModalities: ["text", "image"],
    supportedParameters: BASE_PARAMS,
    description: "Anthropic's fast model with text and image input and tool calling.",
  }),
  paid("blockrun", "deepseek/deepseek-v4.1-flash", "deepseek/deepseek-v4.1-flash", "DeepSeek V4.1 Flash", {
    inPrice: 1.4e-7,
    outPrice: 2.8e-7,
    cachedPrice: 6e-9,
    contextLength: 1048576,
    maxOutput: 65536,
    inputModalities: ["text", "image"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "DeepSeek's fast model with text and image input and tool calling.",
  }),
  paid("blockrun", "deepseek/deepseek-chat", "deepseek/deepseek-chat", "DeepSeek Chat", {
    inPrice: 1.4e-7,
    outPrice: 2.8e-7,
    cachedPrice: 6e-9,
    contextLength: 1048576,
    maxOutput: 65536,
    inputModalities: ["text"],
    supportedParameters: BASE_PARAMS,
    description: "DeepSeek's general chat model with tool calling.",
  }),
  paid("blockrun", "anthropic/claude-sonnet-5.5", "anthropic/claude-sonnet-5.5", "Claude Sonnet 5.5", {
    inPrice: 2e-6,
    outPrice: 1e-5,
    cachedPrice: 1e-7,
    contextLength: 1000000,
    maxOutput: 128000,
    servedPrefixes: ["claude-sonnet-5-5"],
    inputModalities: ["text", "image"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "Anthropic's everyday model for coding and agents, with text and image input and tool calling.",
  }),
  paid("blockrun", "anthropic/claude-opus-5.5", "anthropic/claude-opus-5.5", "Claude Opus 5.5", {
    inPrice: 4e-6,
    outPrice: 2e-5,
    cachedPrice: 2e-7,
    contextLength: 1000000,
    maxOutput: 128000,
    servedPrefixes: ["claude-opus-5-5"],
    inputModalities: ["text", "image"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "Anthropic's most capable model for deep reasoning and agentic coding, with text and image input and tool calling.",
  }),
  paid("blockrun", "openai/gpt-6.2-sol", "openai/gpt-6.2-sol", "GPT-6.2 Sol", {
    inPrice: 2e-6,
    outPrice: 1e-5,
    cachedPrice: 1e-7,
    contextLength: 1050000,
    maxOutput: 128000,
    servedPrefixes: ["gpt-6.2-sol"],
    upstreamBilling: "max_tokens",
    inputModalities: ["text", "image"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "OpenAI's everyday model for coding and agents, with text and image input and tool calling. Prompts over 272K tokens cost more.",
  }),
  paid("blockrun", "google/gemini-3.1-pro", "google/gemini-3.1-pro", "Gemini 3.1 Pro", {
    inPrice: 2e-6,
    outPrice: 1.2e-5,
    cachedPrice: 2e-7,
    contextLength: 1048576,
    maxOutput: 65536,
    upstreamBilling: "max_tokens",
    inputModalities: ["text", "image"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "Google's reasoning model for coding and agents, with text and image input and tool calling. Prompts over 200K tokens cost more.",
  }),
  paid("blockrun", "openai/gpt-6.2-astra", "openai/gpt-6.2-astra", "GPT-6.2 Astra", {
    inPrice: 8e-6,
    outPrice: 4e-5,
    cachedPrice: 4e-7,
    contextLength: 1050000,
    maxOutput: 128000,
    servedPrefixes: ["gpt-6.2-astra"],
    upstreamBilling: "max_tokens",
    inputModalities: ["text", "image"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "OpenAI's most capable GPT-6.2 model for the hardest long-horizon projects, from start to finish. May 2026 knowledge, 1M context. Prompts over 272K tokens cost more.",
  }),
  paid("blockrun", "openai/gpt-6-astra", "openai/gpt-6-astra", "GPT-6 Astra", {
    inPrice: 1e-5,
    outPrice: 5e-5,
    cachedPrice: 1e-6,
    contextLength: 1050000,
    maxOutput: 128000,
    servedPrefixes: ["gpt-6-astra"],
    upstreamBilling: "max_tokens",
    inputModalities: ["text", "image"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "OpenAI flagship. GPT-6 generation, tuned for long-horizon agentic work and computer use. 1M context. Prompts over 272K tokens cost more.",
  }),
  paid("blockrun", "openai/gpt-6.1-sol", "openai/gpt-6.1-sol", "GPT-6.1 Sol", {
    inPrice: 2e-6,
    outPrice: 1e-5,
    cachedPrice: 1e-7,
    contextLength: 1050000,
    maxOutput: 128000,
    servedPrefixes: ["gpt-6.1-sol"],
    upstreamBilling: "max_tokens",
    inputModalities: ["text", "image"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "Refreshed GPT-6 Sol. Complex coding and agentic workflows below the Astra flagship, April 2026 knowledge. 1M context. Prompts over 272K tokens cost more.",
  }),
  paid("blockrun", "openai/gpt-6.1-terra", "openai/gpt-6.1-terra", "GPT-6.1 Terra", {
    inPrice: 1e-6,
    outPrice: 5e-6,
    cachedPrice: 5e-8,
    contextLength: 1050000,
    maxOutput: 128000,
    servedPrefixes: ["gpt-6.1-terra"],
    upstreamBilling: "max_tokens",
    inputModalities: ["text", "image"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "OpenAI's cost-efficient GPT-6.1 model for coding, computer use and agents at scale. June 2026 knowledge, 1M context. Prompts over 272K tokens cost more.",
  }),
  paid("blockrun", "openai/gpt-6-sol", "openai/gpt-6-sol", "GPT-6 Sol", {
    inPrice: 2e-6,
    outPrice: 1e-5,
    cachedPrice: 2e-7,
    contextLength: 1050000,
    maxOutput: 128000,
    servedPrefixes: ["gpt-6-sol"],
    upstreamBilling: "max_tokens",
    inputModalities: ["text", "image"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "Cost-efficient GPT-6 tier. Complex coding and agentic workflows below the Astra flagship. 1M context. Prompts over 272K tokens cost more.",
  }),
  paid("blockrun", "openai/gpt-6-luna", "openai/gpt-6-luna", "GPT-6 Luna", {
    inPrice: 1e-7,
    outPrice: 5e-7,
    cachedPrice: 1e-8,
    contextLength: 1050000,
    maxOutput: 128000,
    servedPrefixes: ["gpt-6-luna"],
    upstreamBilling: "max_tokens",
    inputModalities: ["text", "image"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "Fast, low-cost GPT-6 tier. High-volume chat, classification and lightweight agentic work. 1M context. Prompts over 272K tokens cost more.",
  }),
  paid("blockrun", "openai/gpt-5.6-sol", "openai/gpt-5.6-sol", "GPT-5.6 Sol", {
    inPrice: 4e-6,
    outPrice: 2e-5,
    cachedPrice: 4e-7,
    contextLength: 1050000,
    maxOutput: 128000,
    upstreamBilling: "max_tokens",
    inputModalities: ["text", "image"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "Top GPT-5.6 tier. Deepest reasoning for complex coding, agentic workflows, and long-horizon problems. 1M context. Prompts over 272K tokens cost more.",
  }),
  paid("blockrun", "openai/gpt-5.6-terra", "openai/gpt-5.6-terra", "GPT-5.6 Terra", {
    inPrice: 2e-6,
    outPrice: 1.2e-5,
    cachedPrice: 2e-7,
    contextLength: 1050000,
    maxOutput: 128000,
    upstreamBilling: "max_tokens",
    inputModalities: ["text", "image"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "Balanced GPT-5.6 tier. Everyday coding, reasoning, and agentic tasks at half the flagship price. 1M context. Prompts over 272K tokens cost more.",
  }),
  paid("blockrun", "openai/gpt-5.6-luna", "openai/gpt-5.6-luna", "GPT-5.6 Luna", {
    inPrice: 2e-7,
    outPrice: 1.2e-6,
    cachedPrice: 2e-8,
    contextLength: 1050000,
    maxOutput: 128000,
    upstreamBilling: "max_tokens",
    inputModalities: ["text", "image"],
    supportedParameters: BASE_PARAMS,
    description: "Cost-efficient GPT-5.6 tier for high-volume, latency-sensitive chat and lightweight agentic workflows. 1M context. Prompts over 272K tokens cost more.",
  }),
  paid("blockrun", "openai/gpt-5.6-sol-pro", "openai/gpt-5.6-sol-pro", "GPT-5.6 Sol Pro", {
    inPrice: 4e-6,
    outPrice: 2e-5,
    cachedPrice: 4e-7,
    contextLength: 1050000,
    maxOutput: 128000,
    upstreamBilling: "max_tokens",
    inputModalities: ["text", "image"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "Highest-capability GPT-5.6. Sol with pro reasoning mode for the hardest problems and long-running agentic work. 1M context. Prompts over 272K tokens cost more.",
  }),
  paid("blockrun", "openai/gpt-5.6-terra-pro", "openai/gpt-5.6-terra-pro", "GPT-5.6 Terra Pro", {
    inPrice: 2e-6,
    outPrice: 1.2e-5,
    cachedPrice: 2e-7,
    contextLength: 1050000,
    maxOutput: 128000,
    upstreamBilling: "max_tokens",
    inputModalities: ["text", "image"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "GPT-5.6 Terra with pro reasoning mode. Deeper responses on complex tasks at half the standard Terra rate. 1M context. Prompts over 272K tokens cost more.",
  }),
  paid("blockrun", "openai/gpt-5.6-luna-pro", "openai/gpt-5.6-luna-pro", "GPT-5.6 Luna Pro", {
    inPrice: 2e-7,
    outPrice: 1.2e-6,
    cachedPrice: 2e-8,
    contextLength: 1050000,
    maxOutput: 128000,
    upstreamBilling: "max_tokens",
    inputModalities: ["text", "image"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "GPT-5.6 Luna with pro reasoning mode. Budget tier with deeper reasoning for high-volume workloads. 1M context. Prompts over 272K tokens cost more.",
  }),
  paid("blockrun", "openai/gpt-5.5", "openai/gpt-5.5", "GPT-5.5", {
    inPrice: 5e-6,
    outPrice: 3e-5,
    cachedPrice: 5e-7,
    contextLength: 1050000,
    maxOutput: 128000,
    upstreamBilling: "max_tokens",
    inputModalities: ["text", "image"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "First fully retrained base since GPT-4.5. 1M context, 128K output, native agent + computer use. Prompts over 272K tokens cost more.",
  }),
  paid("blockrun", "openai/gpt-5.5-pro", "openai/gpt-5.5-pro", "GPT-5.5 Pro", {
    inPrice: 3e-5,
    outPrice: 0.00018,
    contextLength: 1050000,
    maxOutput: 128000,
    servedPrefixes: ["gpt-5.5-pro"],
    upstreamBilling: "max_tokens",
    inputModalities: ["text", "image"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "Premium GPT-5.5 with maximum compute for the hardest problems. Prompts over 272K tokens cost more.",
  }),
  paid("blockrun", "openai/chat-latest", "openai/chat-latest", "ChatGPT Instant (GPT-5.5)", {
    inPrice: 5e-6,
    outPrice: 3e-5,
    cachedPrice: 5e-7,
    contextLength: 128000,
    maxOutput: 128000,
    servedPrefixes: ["chat-latest"],
    upstreamBilling: "max_tokens",
    inputModalities: ["text", "image"],
    supportedParameters: BASE_PARAMS,
    description: "ChatGPT's default model. The rolling chat-latest alias, currently GPT-5.5 Instant. Tuned for speed and concision, same price as GPT-5.5.",
  }),
  paid("blockrun", "openai/gpt-5.4", "openai/gpt-5.4", "GPT-5.4", {
    inPrice: 2.5e-6,
    outPrice: 1.5e-5,
    cachedPrice: 2.5e-7,
    contextLength: 1050000,
    maxOutput: 128000,
    upstreamBilling: "max_tokens",
    inputModalities: ["text", "image"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "GPT-5.4 frontier model with 1M context, native computer use, and thinking mode. Prompts over 272K tokens cost more.",
  }),
  paid("blockrun", "openai/gpt-5.4-pro", "openai/gpt-5.4-pro", "GPT-5.4 Pro", {
    inPrice: 3e-5,
    outPrice: 0.00018,
    contextLength: 1050000,
    maxOutput: 128000,
    servedPrefixes: ["gpt-5.4-pro"],
    upstreamBilling: "max_tokens",
    inputModalities: ["text", "image"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "Premium GPT-5.4 with maximum compute for the hardest problems. Prompts over 272K tokens cost more.",
  }),
  paid("blockrun", "openai/gpt-5.1", "openai/gpt-5.1", "GPT-5.1", {
    inPrice: 1.25e-6,
    outPrice: 1e-5,
    cachedPrice: 1.25e-7,
    contextLength: 400000,
    maxOutput: 128000,
    servedPrefixes: ["gpt-5.1"],
    upstreamBilling: "max_tokens",
    inputModalities: ["text", "image"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "Frontier model with 400K context and configurable reasoning effort.",
  }),
  paid("blockrun", "openai/gpt-5.2", "openai/gpt-5.2", "GPT-5.2", {
    inPrice: 1.75e-6,
    outPrice: 1.4e-5,
    cachedPrice: 1.75e-7,
    contextLength: 400000,
    maxOutput: 128000,
    upstreamBilling: "max_tokens",
    inputModalities: ["text", "image"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "Frontier model with 400K context and adaptive reasoning.",
  }),
  paid("blockrun", "openai/gpt-5.4-mini", "openai/gpt-5.4-mini", "GPT-5.4 Mini", {
    inPrice: 7.5e-7,
    outPrice: 4.5e-6,
    cachedPrice: 7.5e-8,
    contextLength: 400000,
    maxOutput: 128000,
    upstreamBilling: "max_tokens",
    inputModalities: ["text", "image"],
    supportedParameters: BASE_PARAMS,
    description: "Strongest mini model for coding, computer use, and subagents with GPT-5.4 capabilities.",
  }),
  paid("blockrun", "openai/gpt-5-mini", "openai/gpt-5-mini", "GPT-5 Mini", {
    inPrice: 2.5e-7,
    outPrice: 2e-6,
    cachedPrice: 2.5e-8,
    contextLength: 200000,
    maxOutput: 128000,
    upstreamBilling: "max_tokens",
    inputModalities: ["text"],
    supportedParameters: BASE_PARAMS,
    description: "Cost-optimized reasoning and chat.",
  }),
  paid("blockrun", "openai/gpt-5.4-nano", "openai/gpt-5.4-nano", "GPT-5.4 Nano", {
    inPrice: 2e-7,
    outPrice: 1.25e-6,
    cachedPrice: 2e-8,
    contextLength: 1050000,
    maxOutput: 128000,
    upstreamBilling: "max_tokens",
    inputModalities: ["text"],
    supportedParameters: BASE_PARAMS,
    description: "Fastest and most affordable GPT-5.4 model for high-throughput tasks.",
  }),
  paid("blockrun", "openai/gpt-5.2-pro", "openai/gpt-5.2-pro", "GPT-5.2 Pro", {
    inPrice: 2.1e-5,
    outPrice: 0.000168,
    contextLength: 400000,
    maxOutput: 128000,
    servedPrefixes: ["gpt-5.2-pro"],
    upstreamBilling: "max_tokens",
    inputModalities: ["text", "image"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "Uses more compute for consistently better answers.",
  }),
  paid("blockrun", "openai/gpt-5.3-codex", "openai/gpt-5.3-codex", "GPT-5.3 Codex", {
    inPrice: 1.75e-6,
    outPrice: 1.4e-5,
    cachedPrice: 1.75e-7,
    contextLength: 400000,
    maxOutput: 128000,
    servedPrefixes: ["gpt-5.3-codex"],
    upstreamBilling: "max_tokens",
    inputModalities: ["text"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "Industry-leading agentic coding model. 400K context, reasoning, tool use, and complex execution.",
  }),
  paid("blockrun", "openai/gpt-4.1", "openai/gpt-4.1", "GPT-4.1", {
    inPrice: 2e-6,
    outPrice: 8e-6,
    cachedPrice: 5e-7,
    contextLength: 128000,
    maxOutput: 32768,
    upstreamBilling: "max_tokens",
    inputModalities: ["text", "image"],
    supportedParameters: BASE_PARAMS,
    description: "Latest GPT-4 generation model.",
  }),
  paid("blockrun", "openai/gpt-4.1-mini", "openai/gpt-4.1-mini", "GPT-4.1 Mini", {
    inPrice: 4e-7,
    outPrice: 1.6e-6,
    cachedPrice: 1e-7,
    contextLength: 128000,
    maxOutput: 32768,
    upstreamBilling: "max_tokens",
    inputModalities: ["text"],
    supportedParameters: BASE_PARAMS,
    description: "Fast and affordable GPT-4.1 model.",
  }),
  paid("blockrun", "openai/gpt-4o", "openai/gpt-4o", "GPT-4o", {
    inPrice: 2.5e-6,
    outPrice: 1e-5,
    cachedPrice: 1.25e-6,
    contextLength: 128000,
    maxOutput: 16384,
    upstreamBilling: "max_tokens",
    inputModalities: ["text", "image"],
    supportedParameters: BASE_PARAMS,
    description: "Multimodal GPT-4o model with text and image input.",
  }),
  paid("blockrun", "openai/gpt-4o-mini", "openai/gpt-4o-mini", "GPT-4o Mini", {
    inPrice: 1.5e-7,
    outPrice: 6e-7,
    cachedPrice: 7.5e-8,
    contextLength: 128000,
    maxOutput: 16384,
    upstreamBilling: "max_tokens",
    inputModalities: ["text"],
    supportedParameters: BASE_PARAMS,
    description: "Fast and affordable GPT-4o model.",
  }),
  paid("blockrun", "openai/o3", "openai/o3", "o3", {
    inPrice: 2e-6,
    outPrice: 8e-6,
    cachedPrice: 5e-7,
    contextLength: 200000,
    maxOutput: 100000,
    servedPrefixes: ["o3"],
    upstreamBilling: "max_tokens",
    inputModalities: ["text"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "o-series reasoning model with improved performance.",
  }),
  paid("blockrun", "anthropic/claude-sonnet-5", "anthropic/claude-sonnet-5", "Claude Sonnet 5", {
    inPrice: 2e-6,
    outPrice: 1e-5,
    cachedPrice: 2e-7,
    contextLength: 1000000,
    maxOutput: 128000,
    servedPrefixes: ["claude-sonnet-5"],
    inputModalities: ["text", "image"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "Sonnet 5. Near-Opus coding/agentic quality at Sonnet cost. 1M context, 128k output, adaptive thinking, vision.",
  }),
  paid("blockrun", "anthropic/claude-sonnet-4.6", "anthropic/claude-sonnet-4.6", "Claude Sonnet 4.6", {
    inPrice: 3e-6,
    outPrice: 1.5e-5,
    cachedPrice: 3e-7,
    contextLength: 1000000,
    maxOutput: 128000,
    servedPrefixes: ["claude-sonnet-4-6"],
    inputModalities: ["text", "image"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "Sonnet 4.6. A balance of intelligence, speed, and cost.",
  }),
  paid("blockrun", "anthropic/claude-sonnet-4.5", "anthropic/claude-sonnet-4.5", "Claude Sonnet 4.5", {
    inPrice: 3e-6,
    outPrice: 1.5e-5,
    cachedPrice: 3e-7,
    contextLength: 200000,
    maxOutput: 64000,
    inputModalities: ["text", "image"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "Sonnet 4.5. Strong coding and agentic performance, vision.",
  }),
  paid("blockrun", "anthropic/claude-opus-4.5", "anthropic/claude-opus-4.5", "Claude Opus 4.5", {
    inPrice: 5e-6,
    outPrice: 2.5e-5,
    cachedPrice: 5e-7,
    contextLength: 200000,
    maxOutput: 64000,
    servedPrefixes: ["claude-opus-4-5"],
    inputModalities: ["text", "image"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "Claude Opus 4.5. Enhanced reasoning and creativity.",
  }),
  paid("blockrun", "anthropic/claude-opus-4.7", "anthropic/claude-opus-4.7", "Claude Opus 4.7", {
    inPrice: 5e-6,
    outPrice: 2.5e-5,
    cachedPrice: 5e-7,
    contextLength: 1000000,
    maxOutput: 128000,
    servedPrefixes: ["claude-opus-4-7"],
    inputModalities: ["text", "image"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "Powerful Claude Opus for complex reasoning and agentic coding. 1M context, 128k output, adaptive thinking.",
  }),
  paid("blockrun", "anthropic/claude-fable-5.2", "anthropic/claude-fable-5.2", "Claude Fable 5.2", {
    inPrice: 8e-6,
    outPrice: 4e-5,
    cachedPrice: 2e-7,
    contextLength: 1000000,
    maxOutput: 128000,
    servedPrefixes: ["claude-fable-5-2"],
    inputModalities: ["text", "image"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "Anthropic's most capable model. Successor to Fable 5.1 at a lower price, for the most demanding reasoning and long-horizon agentic work. 1M context, 128K output, always-on thinking. Anthropic retains requests to this model for 30 days.",
  }),
  paid("blockrun", "anthropic/claude-fable-5.1", "anthropic/claude-fable-5.1", "Claude Fable 5.1", {
    inPrice: 1e-5,
    outPrice: 5e-5,
    cachedPrice: 2.5e-7,
    contextLength: 1000000,
    maxOutput: 128000,
    servedPrefixes: ["claude-fable-5-1"],
    inputModalities: ["text", "image"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "Anthropic's most capable model. Successor to Fable 5 in the same tier at the same price, for the most demanding reasoning and long-horizon agentic work. 1M context, 128K output, always-on thinking.",
  }),
  paid("blockrun", "anthropic/claude-fable-5", "anthropic/claude-fable-5", "Claude Fable 5", {
    inPrice: 1e-5,
    outPrice: 5e-5,
    cachedPrice: 1e-6,
    contextLength: 1000000,
    maxOutput: 128000,
    servedPrefixes: ["claude-fable-5"],
    inputModalities: ["text", "image"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "Mythos-class tier above Opus, for the most demanding reasoning and long-horizon agentic work. 1M context, 128K output, always-on thinking.",
  }),
  paid("blockrun", "anthropic/claude-opus-4.8", "anthropic/claude-opus-4.8", "Claude Opus 4.8", {
    inPrice: 5e-6,
    outPrice: 2.5e-5,
    cachedPrice: 5e-7,
    contextLength: 1000000,
    maxOutput: 128000,
    servedPrefixes: ["claude-opus-4-8"],
    inputModalities: ["text", "image"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "Most capable Claude 4-series Opus for complex reasoning and agentic coding. 1M context, 128k output, adaptive thinking.",
  }),
  paid("blockrun", "anthropic/claude-opus-5", "anthropic/claude-opus-5", "Claude Opus 5", {
    inPrice: 5e-6,
    outPrice: 2.5e-5,
    cachedPrice: 5e-7,
    contextLength: 1000000,
    maxOutput: 128000,
    servedPrefixes: ["claude-opus-5"],
    inputModalities: ["text", "image"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "Opus 5. Step-change over Opus 4.8 for deep reasoning and agentic coding at the same price. 1M context, 128k output, adaptive thinking.",
  }),
  paid("blockrun", "google/gemini-4-carbon", "google/gemini-4-carbon", "Gemini 4 Carbon", {
    inPrice: 4e-6,
    outPrice: 2e-5,
    cachedPrice: 2e-7,
    contextLength: 1048576,
    maxOutput: 65536,
    upstreamBilling: "max_tokens",
    inputModalities: ["text", "image"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "Google's most capable reasoning model, built for complex software engineering, deep math and science, and long autonomous agent work.",
  }),
  paid("blockrun", "google/gemini-4-argon", "google/gemini-4-argon", "Gemini 4 Argon", {
    inPrice: 4e-6,
    outPrice: 2e-5,
    cachedPrice: 2e-7,
    contextLength: 1048576,
    maxOutput: 65536,
    upstreamBilling: "max_tokens",
    inputModalities: ["text", "image"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "Google's mid-tier Gemini 4 model: Gemini 4 intelligence with faster responses and fewer tokens per turn than Carbon.",
  }),
  paid("blockrun", "google/gemini-4-neon", "google/gemini-4-neon", "Gemini 4 Neon", {
    inPrice: 3e-6,
    outPrice: 1.5e-5,
    cachedPrice: 1.5e-7,
    contextLength: 1048576,
    maxOutput: 65536,
    upstreamBilling: "max_tokens",
    inputModalities: ["text", "image"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "Google's newest Gemini 4 model, built for agentic coding, knowledge work and long-context reasoning, with a 1M-token context window.",
  }),
  paid("blockrun", "google/gemini-4-hydrogen", "google/gemini-4-hydrogen", "Gemini 4 Hydrogen", {
    inPrice: 1.5e-6,
    outPrice: 7.5e-6,
    cachedPrice: 7.5e-8,
    contextLength: 1048576,
    maxOutput: 65536,
    upstreamBilling: "max_tokens",
    inputModalities: ["text", "image"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "Google's fast, efficient Gemini 4 model for everyday coding and agentic work, with a 1M-token context window.",
  }),
  paid("blockrun", "google/gemini-3-flash-preview", "google/gemini-3-flash-preview", "Gemini 3 Flash Preview", {
    inPrice: 5e-7,
    outPrice: 3e-6,
    contextLength: 1048576,
    maxOutput: 65536,
    upstreamBilling: "max_tokens",
    inputModalities: ["text", "image"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "Frontier-class performance with Pro-level intelligence at Flash speed and pricing. Includes thinking mode.",
  }),
  paid("blockrun", "google/gemini-3.8-flash", "google/gemini-3.8-flash", "Gemini 3.8 Flash", {
    inPrice: 7.5e-7,
    outPrice: 3.75e-6,
    cachedPrice: 7.5e-8,
    contextLength: 1048576,
    maxOutput: 65536,
    upstreamBilling: "max_tokens",
    inputModalities: ["text", "image"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "Newest-generation Flash with built-in thinking mode. Frontier-class quality at Flash speed.",
  }),
  paid("blockrun", "google/gemini-3.6-flash", "google/gemini-3.6-flash", "Gemini 3.6 Flash", {
    inPrice: 7.5e-7,
    outPrice: 3.75e-6,
    cachedPrice: 7.5e-8,
    contextLength: 1048576,
    maxOutput: 65536,
    upstreamBilling: "max_tokens",
    inputModalities: ["text", "image"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "Gemini 3.6 Flash with built-in thinking mode. Frontier-class quality at Flash speed.",
  }),
  paid("blockrun", "google/gemini-3.5-flash-lite", "google/gemini-3.5-flash-lite", "Gemini 3.5 Flash Lite", {
    inPrice: 3e-7,
    outPrice: 2.5e-6,
    cachedPrice: 3e-8,
    contextLength: 1048576,
    maxOutput: 65536,
    upstreamBilling: "max_tokens",
    inputModalities: ["text", "image"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "Latest Flash Lite. Ultra-fast, lightweight Gemini with thinking mode for high-throughput tasks.",
  }),
  paid("blockrun", "google/gemini-3.1-flash-lite", "google/gemini-3.1-flash-lite", "Gemini 3.1 Flash Lite", {
    inPrice: 2.5e-7,
    outPrice: 1.5e-6,
    cachedPrice: 2.5e-8,
    contextLength: 1048576,
    maxOutput: 65536,
    upstreamBilling: "max_tokens",
    inputModalities: ["text"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "Ultra-fast and lightweight Gemini 3.1 model with thinking mode for high-throughput tasks.",
  }),
  paid("blockrun", "google/gemini-2.5-flash-lite", "google/gemini-2.5-flash-lite", "Gemini 2.5 Flash Lite", {
    inPrice: 1e-7,
    outPrice: 4e-7,
    cachedPrice: 1e-8,
    contextLength: 1048576,
    maxOutput: 65536,
    upstreamBilling: "max_tokens",
    inputModalities: ["text"],
    supportedParameters: BASE_PARAMS,
    description: "Most economical Gemini model, ultra-fast and lightweight.",
  }),
  paid("blockrun", "deepseek/deepseek-v4-flash-vision-exp", "deepseek/deepseek-v4-flash-vision-exp", "DeepSeek V4 Flash Vision", {
    inPrice: 3e-7,
    outPrice: 1.2e-6,
    cachedPrice: 7e-9,
    contextLength: 1048576,
    maxOutput: 65536,
    inputModalities: ["text", "image"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "DeepSeek V4 Flash Vision. 1M context with text and image input. Experimental multimodal tier of the V4 Flash family.",
  }),
  paid("blockrun", "deepseek/deepseek-v4-pro", "deepseek/deepseek-v4-pro", "DeepSeek V4 Pro", {
    inPrice: 1.32e-6,
    outPrice: 3.96e-6,
    cachedPrice: 2.1e-7,
    contextLength: 1048576,
    maxOutput: 65536,
    inputModalities: ["text"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "DeepSeek V4 flagship. 1.6T MoE / 49B active, 1M context. Strongest open-weight reasoner. Thinking mode default.",
  }),
  paid("blockrun", "deepseek/deepseek-reasoner", "deepseek/deepseek-reasoner", "DeepSeek Reasoner (V4.1 Flash)", {
    inPrice: 1.4e-7,
    outPrice: 2.8e-7,
    cachedPrice: 6e-9,
    contextLength: 1048576,
    maxOutput: 65536,
    inputModalities: ["text", "image"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "DeepSeek V4.1 Flash with thinking enabled by default, for reasoning tasks.",
  }),
  paid("blockrun", "moonshot/kimi-k3.1-pro", "moonshot/kimi-k3.1-pro", "Kimi K3.1 Pro", {
    inPrice: 2e-6,
    outPrice: 1e-5,
    cachedPrice: 2e-7,
    contextLength: 1048576,
    maxOutput: 65536,
    upstreamBilling: "max_tokens",
    inputModalities: ["text", "image"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "Moonshot's flagship. Post-trained successor to Kimi K3 for long-horizon coding and agents. 1M context, image + text input, returns reasoning_content.",
  }),
  paid("blockrun", "zai/glm-5.3", "zai/glm-5.3", "GLM-5.3", {
    inPrice: 1.4e-6,
    outPrice: 4.4e-6,
    cachedPrice: 2.6e-7,
    contextLength: 1000000,
    maxOutput: 131072,
    upstreamBilling: "max_tokens",
    inputModalities: ["text"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "Z.AI's flagship. 1M-token context with always-on reasoning, strong at long-horizon coding.",
  }),
  paid("blockrun", "zai/glm-5.2", "zai/glm-5.2", "GLM-5.2", {
    inPrice: 1.4e-6,
    outPrice: 4.4e-6,
    cachedPrice: 2.6e-7,
    contextLength: 1000000,
    maxOutput: 131072,
    upstreamBilling: "max_tokens",
    inputModalities: ["text"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "Z.AI GLM-5.2. 1M-token context, strong open-source long-horizon coding.",
  }),
  paid("blockrun", "zai/glm-5.1", "zai/glm-5.1", "GLM-5.1", {
    inPrice: 1.4e-6,
    outPrice: 4.4e-6,
    cachedPrice: 2.6e-7,
    contextLength: 200000,
    maxOutput: 128000,
    upstreamBilling: "max_tokens",
    inputModalities: ["text"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "Z.AI GLM-5.1 for long-horizon coding and agents. 200K context.",
  }),
  paid("blockrun", "zai/glm-5", "zai/glm-5", "GLM-5", {
    inPrice: 1e-6,
    outPrice: 3.2e-6,
    cachedPrice: 2e-7,
    contextLength: 200000,
    maxOutput: 128000,
    upstreamBilling: "max_tokens",
    inputModalities: ["text"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "Z.AI's foundation model with 200K context. Strong reasoning and agentic capabilities.",
  }),
  paid("blockrun", "zai/glm-5-turbo", "zai/glm-5-turbo", "GLM-5 Turbo", {
    inPrice: 1.2e-6,
    outPrice: 4e-6,
    contextLength: 200000,
    maxOutput: 128000,
    upstreamBilling: "max_tokens",
    inputModalities: ["text"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "Optimized GLM-5 variant with faster inference.",
  }),
  paid("blockrun", "xai/grok-4.3", "xai/grok-4.3", "Grok 4.3", {
    inPrice: 1.25e-6,
    outPrice: 2.5e-6,
    cachedPrice: 2e-7,
    contextLength: 1000000,
    maxOutput: 16384,
    upstreamBilling: "max_tokens",
    inputModalities: ["text", "image"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "xAI's Grok 4.3 reasoning model. 1M context, vision-capable, tuned for agentic workflows and instruction-following. Prompts over 200K tokens cost more.",
  }),
  paid("blockrun", "xai/grok-4.7", "xai/grok-4.7", "Grok 4.7", {
    inPrice: 2e-6,
    outPrice: 6e-6,
    cachedPrice: 5e-7,
    contextLength: 500000,
    maxOutput: 16384,
    upstreamBilling: "max_tokens",
    inputModalities: ["text", "image"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "xAI's flagship Grok 4.7. 500K context, vision, always-on reasoning with selectable effort (low to xhigh). Prompts over 200K tokens cost more.",
  }),
  paid("blockrun", "xai/grok-4.6", "xai/grok-4.6", "Grok 4.6", {
    inPrice: 2e-6,
    outPrice: 6e-6,
    cachedPrice: 5e-7,
    contextLength: 500000,
    maxOutput: 16384,
    upstreamBilling: "max_tokens",
    inputModalities: ["text", "image"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "xAI's Grok 4.6. 500K context, chain-of-thought reasoning with selectable effort. Prompts over 200K tokens cost more.",
  }),
  paid("blockrun", "xai/grok-4.5", "xai/grok-4.5", "Grok 4.5", {
    inPrice: 2e-6,
    outPrice: 6e-6,
    cachedPrice: 3e-7,
    contextLength: 500000,
    maxOutput: 16384,
    upstreamBilling: "max_tokens",
    inputModalities: ["text", "image"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "xAI's Grok 4.5. 500K context, vision-capable, chain-of-thought reasoning. Prompts over 200K tokens cost more.",
  }),
  paid("blockrun", "minimax/minimax-m3", "minimax/minimax-m3", "MiniMax M3", {
    inPrice: 3e-7,
    outPrice: 1.2e-6,
    contextLength: 1048576,
    maxOutput: 65536,
    upstreamBilling: "max_tokens",
    inputModalities: ["text"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "MiniMax's M3 flagship. 1M context, strong reasoning + coding.",
  }),
  paid("blockrun", "qwen/qwen3.8-max", "qwen/qwen3.8-max", "Qwen3.8 Max", {
    inPrice: 2e-6,
    outPrice: 6e-6,
    contextLength: 1000000,
    maxOutput: 131072,
    upstreamBilling: "max_tokens",
    inputModalities: ["text"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "Alibaba's Qwen3.8 Max. Current flagship of the Qwen line. 1M context, 131K output.",
  }),
  paid("blockrun", "qwen/qwen3.7-max", "qwen/qwen3.7-max", "Qwen3.7 Max", {
    inPrice: 1.475e-6,
    outPrice: 4.425e-6,
    contextLength: 1000000,
    maxOutput: 65536,
    upstreamBilling: "max_tokens",
    inputModalities: ["text"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "Alibaba's Qwen3.7 Max tier. 1M context, strong reasoning, coding, and agentic tool use. Live-verified 2026-07-20.",
  }),
  paid("blockrun", "qwen/qwen3.7-plus", "qwen/qwen3.7-plus", "Qwen3.7 Plus", {
    inPrice: 3.2e-7,
    outPrice: 1.28e-6,
    contextLength: 1000000,
    maxOutput: 131072,
    upstreamBilling: "max_tokens",
    inputModalities: ["text"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "Alibaba's balanced Qwen tier. 1M context with reasoning, coding, and agentic tool use at a fraction of the Max price. Prompts over 256K tokens cost more.",
  }),
  paid("blockrun", "qwen/qwen3.7-flash", "qwen/qwen3.7-flash", "Qwen3.7 Flash", {
    inPrice: 3e-8,
    outPrice: 1.3e-7,
    contextLength: 1000000,
    maxOutput: 65536,
    upstreamBilling: "max_tokens",
    inputModalities: ["text"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "Alibaba's fastest Qwen tier. 1M context reasoning for high-volume, latency-sensitive workloads. Prompts over 32K tokens cost more.",
  }),
  paid("blockrun", "qwen/qwen3.8-flash", "qwen/qwen3.8-flash", "Qwen3.8 Flash", {
    inPrice: 1.5e-7,
    outPrice: 4.7e-7,
    contextLength: 1000000,
    maxOutput: 131072,
    upstreamBilling: "max_tokens",
    inputModalities: ["text", "image"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "Alibaba's Qwen3.8 Flash. 125B MoE with hybrid attention, 1M context, image input. Outperforms the Qwen3.7 Plus tier at a lower price.",
  }),
  paid("blockrun", "tencent/hy4-preview", "tencent/hy4-preview", "Tencent Hy4 Preview", {
    inPrice: 8.34e-7,
    outPrice: 2.501e-6,
    contextLength: 1048576,
    maxOutput: 64000,
    upstreamBilling: "max_tokens",
    inputModalities: ["text"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "Tencent's Hy4. 770B mixture-of-experts, Apache 2.0, 1M context. A large open flagship at a fraction of closed-model pricing.",
  }),
  paid("blockrun", "mistral/mistral-large-4", "mistral/mistral-large-4", "Mistral Large 4", {
    inPrice: 1.36e-6,
    outPrice: 4.18e-6,
    contextLength: 524288,
    maxOutput: 262144,
    upstreamBilling: "max_tokens",
    inputModalities: ["text", "image"],
    supportedParameters: [...BASE_PARAMS, "reasoning"],
    description: "Mistral's flagship. Multimodal reasoning model for coding and agentic work. 512K context, image input.",
  }),
  image("blockrun", "openai/gpt-image-1", "openai/gpt-image-1", "GPT Image 1", {
    sizes: { "1024x1024": 0.02, "1536x1024": 0.04, "1024x1536": 0.04 },
    description: "OpenAI's native image generation from GPT-4o.",
    slow: true,
  }),
  image("blockrun", "openai/gpt-image-2", "openai/gpt-image-2", "GPT Image 2", {
    sizes: { "1024x1024": 0.06, "1536x1024": 0.12, "1024x1536": 0.12 },
    description: "OpenAI's GPT Image 2, with multilingual text rendering and character consistency.",
  }),
  image("blockrun", "openai/gpt-image-2.5-flare", "openai/gpt-image-2.5-flare", "GPT Image 2.5 Flare", {
    sizes: { "1024x1024": 0.28, "1536x1024": 0.56, "1024x1536": 0.56 },
    description: "OpenAI's fast GPT Image 2.5 model for high-quality everyday image generation.",
  }),
  image("blockrun", "openai/gpt-image-2.5-sunburst", "openai/gpt-image-2.5-sunburst", "GPT Image 2.5 Sunburst", {
    sizes: { "1024x1024": 0.28, "1536x1024": 0.56, "1024x1536": 0.56 },
    description: "OpenAI's most capable GPT Image 2.5 model, for high-precision image generation.",
    slow: true,
  }),
  image("blockrun", "openai/gpt-image-2.6-flare", "openai/gpt-image-2.6-flare", "GPT Image 2.6 Flare", {
    sizes: { "1024x1024": 0.28, "1536x1024": 0.56, "1024x1536": 0.56 },
    description: "OpenAI's fast GPT Image 2.6 model for interactive image generation.",
  }),
  image("blockrun", "openai/gpt-image-2.6-sunburst", "openai/gpt-image-2.6-sunburst", "GPT Image 2.6 Sunburst", {
    sizes: { "1024x1024": 0.28, "1536x1024": 0.56, "1024x1536": 0.56 },
    description: "OpenAI's GPT Image 2.6 model for detailed image generation.",
    slow: true,
  }),
  image("blockrun", "google/nano-banana-pro", "google/nano-banana-pro", "Nano Banana Pro", {
    sizes: { "1024x1024": 0.17, "2048x2048": 0.17, "4096x4096": 0.3 },
    description: "Google's Gemini 3 Pro image generation, the highest quality, up to 4K.",
  }),
  image("blockrun", "google/nano-banana", "google/nano-banana", "Nano Banana", {
    sizes: square(0.05),
    description: "Google's Gemini 2.5 Flash image generation, fast and efficient.",
  }),
  image("blockrun", "google/nano-banana-2", "google/nano-banana-2", "Nano Banana 2", {
    sizes: square(0.09),
    description: "Google's Gemini 3.1 Flash image generation. Returns a wide image (about 1408x768).",
  }),
  image("blockrun", "google/nano-banana-2-lite", "google/nano-banana-2-lite", "Nano Banana 2 Lite", {
    sizes: square(0.05),
    description: "Google's lowest-cost Gemini 3.1 Flash Lite image generation. Returns a wide image (about 1408x768).",
  }),
  image("blockrun", "google/nano-banana-2.1", "google/nano-banana-2.1", "Nano Banana 2.1", {
    sizes: square(0.07),
    description: "Google's Nano Banana 2.1, a Flash-tier image model with thinking. Returns a wide image (about 1376x768).",
  }),
  image("blockrun", "xai/grok-imagine-image", "xai/grok-imagine-image", "Grok Imagine", {
    sizes: square(0.02),
    description: "xAI's fast Grok Imagine image generation. The output aspect ratio may differ from the size asked.",
  }),
  image("blockrun", "xai/grok-imagine-image-2.0", "xai/grok-imagine-image-2.0", "Grok Imagine 2.0", {
    sizes: square(0.04),
    description: "xAI's Grok Imagine 2.0 at low quality. The output aspect ratio may differ from the size asked.",
  }),
  image("blockrun", "xai/grok-imagine-image-pro", "xai/grok-imagine-image-pro", "Grok Imagine Pro", {
    sizes: square(0.06),
    description: "xAI's Grok Imagine 2.0 at medium quality, with finer detail.",
    slow: true,
  }),
  image("blockrun", "bytedance/seedream-5-pro", "bytedance/seedream-5-pro", "Seedream 5.0 Pro", {
    sizes: {
      "1024x1024": 0.045,
      "1280x720": 0.045,
      "2048x1024": 0.045,
      "2048x2048": 0.09,
      "2304x1728": 0.09,
      "1728x2304": 0.09,
      "2848x1600": 0.09,
      "1600x2848": 0.09,
    },
    description: "ByteDance's flagship image model, up to 4K-class resolution.",
    slow: true,
  }),
  image("blockrun", "zai/cogview-4", "zai/cogview-4", "CogView-4", {
    sizes: { "512x512": 0.015, "768x768": 0.015, "1024x1024": 0.015, "768x1344": 0.015, "1344x768": 0.015, "1440x1440": 0.02 },
    description: "Zhipu AI's CogView-4, up to 1440x1440.",
  }),
  image("libertai", "alibaba/z-image-turbo", "z-image-turbo", "Z-Image Turbo", {
    sizes: square(0.005),
    description: "Alibaba Tongyi's open Z-Image Turbo, fast and cheap. Returns base64 PNG only.",
  }),
  ...SPEECH_MODELS.filter((m) => ENABLED_SPEECH.has(m.id)),
];

/**
 * Free chat models that may answer for one another when BlockRun rate limits the requested one, in
 * preference order. They share one flat price, so a substitution never changes what the customer pays.
 * Models without verified tool calling come last.
 */
export const FREE_FALLBACK_ORDER: readonly string[] = [
  "nvidia/nemotron-3.5-bolt",
  "poolside/laguna-xs-2.1",
  "nvidia/nemotron-3-super-120b",
  "nvidia/minimax-m3.1-flash",
  "stepfun/step-5-preview",
  "nvidia/nemotron-3.5-lightning",
  "thinkingmachines/inkling-2-small",
  "nvidia/nemotron-3-ultra-550b",
  "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
];

const DATE_SUFFIX = /^-\d{4}-?\d{2}-?\d{2}$/;

// Exact or date-suffixed only: a bare prefix would let `claude-fable-5` accept `claude-fable-5-1`.
export function servedMatches(m: ModelSpec, served: string): boolean {
  if (served === m.upstreamId) return true;
  return (m.servedPrefixes ?? []).some((p) => served === p || (served.startsWith(p) && DATE_SUFFIX.test(served.slice(p.length))));
}

// A model matches when any of the given networks supports it.
export function findModel(id: string, networks: Env | readonly Env[]): ModelSpec | undefined {
  const list = typeof networks === "string" ? [networks] : networks;
  return MODELS.find((m) => m.id === id && m.networks.some((n) => list.includes(n)));
}

function perToken(usd: number): string {
  return usd.toFixed(12).replace(/0+$/, "").replace(/\.$/, "");
}

// `pricing.request` is the price on the most expensive listed network; `rhizo.request_by_network`
// has each network's price. Metered prices are per token, with a minimum margin of FIXED_FEE_ATOMIC;
// `rhizo.upstream_billing: "max_tokens"` means the price counts max_tokens in full and is not refunded.
export function toOpenRouterModel(m: ModelSpec, networks: readonly Env[] = m.networks): Record<string, unknown> {
  const listed = m.networks.filter((n) => networks.includes(n));
  if (m.image) return toOpenRouterImageModel(m, m.image, listed);
  if (m.speech) return toOpenRouterSpeechModel(m, m.speech, listed);
  const byNetwork = Object.fromEntries(listed.map((n) => [n, usdString(FLAT_PRICE_ATOMIC[n])]));
  const pricing =
    m.billing === "flat"
      ? { request: usdString(listed.map((n) => FLAT_PRICE_ATOMIC[n]).reduce((a, b) => (a > b ? a : b), 0n)) }
      : {
          prompt: perToken((m.inPrice ?? 0) * MARKUP),
          completion: perToken((m.outPrice ?? 0) * MARKUP),
          ...(m.cachedPrice !== undefined
            ? { input_cache_read: perToken(m.cachedPrice * MARKUP) }
            : {}),
        };
  return {
    id: m.id,
    object: "model",
    name: m.name,
    context_length: m.contextLength,
    top_provider: { context_length: m.contextLength, max_completion_tokens: m.maxOutput },
    description: m.description,
    architecture: {
      modality: m.inputModalities.includes("image") ? "text+image->text" : "text->text",
      input_modalities: m.inputModalities,
      output_modalities: ["text"],
    },
    supported_parameters: m.supportedParameters,
    pricing,
    // Extension field, not part of the OpenRouter schema.
    rhizo: {
      kind: "chat",
      networks: listed,
      // Prices are USD. HBAR offers convert them at the mirror node HBAR/USD rate plus hbar_margin.
      payment_assets: ["USDC", "HBAR"],
      hbar_margin: (Number(HBAR_MARGIN_BPS) / 10_000).toString(),
      ...(m.billing === "flat"
        ? { request_by_network: byNetwork }
        : { min_fee: usdString(FIXED_FEE_ATOMIC), upstream_billing: m.upstreamBilling ?? "usage" }),
      ...(m.slow ? { slow: true } : {}),
      ...(m.available === false ? { available: false } : {}),
    },
  };
}

// `pricing.per_image` is Rhizo's price of one image at the default size (n=1); `rhizo.price_by_size`
// has the price of one image per accepted size. n images cost price(n * per-image cost + request fee).
function toOpenRouterImageModel(m: ModelSpec, img: ImageSpec, listed: Env[]): Record<string, unknown> {
  const one = (size: string) => usdString(priceAtomic(imageCostAtomic(img, size, 1)));
  return {
    id: m.id,
    object: "model",
    name: m.name,
    context_length: 0,
    description: m.description,
    architecture: { modality: "text->image", input_modalities: ["text"], output_modalities: ["image"] },
    supported_parameters: m.supportedParameters,
    pricing: { per_image: one(img.defaultSize) },
    rhizo: {
      kind: "image",
      networks: listed,
      payment_assets: ["USDC", "HBAR"],
      hbar_margin: (Number(HBAR_MARGIN_BPS) / 10_000).toString(),
      min_fee: usdString(FIXED_FEE_ATOMIC),
      sizes: Object.keys(img.sizes),
      default_size: img.defaultSize,
      price_by_size: Object.fromEntries(Object.keys(img.sizes).map((s) => [s, one(s)])),
      max_n: MAX_IMAGES,
      response_formats: img.formats,
      ...(m.slow ? { slow: true } : {}),
    },
  };
}

// `pricing.per_1k_chars` is Rhizo's price of a 1000-character request. A request of c characters
// costs price(upstream cost of c), with the upstream's own minimum and the fixed fee.
function toOpenRouterSpeechModel(m: ModelSpec, sp: SpeechSpec, listed: Env[]): Record<string, unknown> {
  return {
    id: m.id,
    object: "model",
    name: m.name,
    context_length: 0,
    description: m.description,
    architecture: { modality: "text->audio", input_modalities: ["text"], output_modalities: ["audio"] },
    supported_parameters: m.supportedParameters,
    pricing: { per_1k_chars: usdString(priceAtomic(speechCostAtomic(sp, 1000))) },
    rhizo: {
      kind: "speech",
      networks: listed,
      payment_assets: ["USDC", "HBAR"],
      hbar_margin: (Number(HBAR_MARGIN_BPS) / 10_000).toString(),
      min_fee: usdString(FIXED_FEE_ATOMIC),
      min_price: usdString(priceAtomic(speechCostAtomic(sp, 0))),
      max_input_chars: sp.maxChars,
      voices: sp.voices,
      response_formats: sp.formats,
      ...(sp.speed ? { speed: { min: sp.speed[0], max: sp.speed[1] } } : {}),
      ...(m.slow ? { slow: true } : {}),
    },
  };
}
