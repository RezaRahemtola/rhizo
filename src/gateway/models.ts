import type { Env } from "../config.js";

// Prices are USD per token as the upstream bills them.
export type ModelSpec = {
  id: string;
  name: string;
  upstream: "blockrun" | "libertai";
  upstreamId: string;
  billing: "flat" | "metered";
  flatPriceAtomic?: bigint;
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
};

export const MARKUP_NUM = 115n;
export const MARKUP_DEN = 100n;
const FLAT_PRICE_ATOMIC = 2000n;

const BASE_PARAMS = ["max_tokens", "temperature", "top_p", "stop", "tools", "tool_choice"];

type Caps = Pick<ModelSpec, "inputModalities" | "supportedParameters" | "description" | "slow">;

function free(id: string, name: string, contextLength: number, caps: Caps, maxOutput = 16384): ModelSpec {
  return {
    id,
    name,
    upstream: "blockrun",
    upstreamId: id,
    billing: "flat",
    flatPriceAtomic: FLAT_PRICE_ATOMIC,
    contextLength,
    maxOutput,
    networks: ["testnet", "mainnet"],
    ...caps,
  };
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
];

// A model matches when any of the given networks supports it.
export function findModel(id: string, networks: Env | readonly Env[]): ModelSpec | undefined {
  const list = typeof networks === "string" ? [networks] : networks;
  return MODELS.find((m) => m.id === id && m.networks.some((n) => list.includes(n)));
}

function perToken(usd: number): string {
  return usd.toFixed(12).replace(/0+$/, "").replace(/\.$/, "");
}

export function toOpenRouterModel(m: ModelSpec): Record<string, unknown> {
  const pricing =
    m.billing === "flat"
      ? { request: (Number(m.flatPriceAtomic ?? 0n) / 1e6).toString() }
      : {
          prompt: perToken((m.inPrice ?? 0) * 1.15),
          completion: perToken((m.outPrice ?? 0) * 1.15),
          ...(m.cachedPrice !== undefined
            ? { input_cache_read: perToken(m.cachedPrice * 1.15) }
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
    ...(m.slow ? { rhizo: { slow: true } } : {}),
  };
}
