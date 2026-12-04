import type { Env } from "../config.js";

// Prices are USD per token as the upstream bills them.
export type ModelSpec = {
  id: string;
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
  /** Prefixes of other `model` values the upstream returns for this model. */
  servedPrefixes?: string[];
};

// The single markup applied to upstream costs, in pricing and in the published per-token prices.
export const MARKUP_NUM = 120n;
export const MARKUP_DEN = 100n;
export const MARKUP = Number(MARKUP_NUM) / Number(MARKUP_DEN);
/** Minimum margin per metered request; covers the refund transfer and the HCS message. */
export const FIXED_FEE_ATOMIC = 3000n;
/** Price of one request to a flat (free upstream) model, per network. */
export const FLAT_PRICE_ATOMIC: Record<Env, bigint> = { testnet: 2000n, mainnet: 3000n };

const usdString = (atomic: bigint) => (Number(atomic) / 1e6).toString();

const BASE_PARAMS = ["max_tokens", "temperature", "top_p", "stop", "tools", "tool_choice"];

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
    supportedParameters: BASE_PARAMS,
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
    supportedParameters: BASE_PARAMS,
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
    supportedParameters: BASE_PARAMS,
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
    supportedParameters: BASE_PARAMS,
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
    supportedParameters: BASE_PARAMS,
    description: "Google's reasoning model for coding and agents, with text and image input and tool calling. Prompts over 200K tokens cost more.",
  }),
];

export function servedMatches(m: ModelSpec, served: string): boolean {
  return served === m.upstreamId || (m.servedPrefixes ?? []).some((p) => served.startsWith(p));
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
      networks: listed,
      ...(m.billing === "flat"
        ? { request_by_network: byNetwork }
        : { min_fee: usdString(FIXED_FEE_ATOMIC), upstream_billing: m.upstreamBilling ?? "usage" }),
      ...(m.slow ? { slow: true } : {}),
    },
  };
}
