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
};

export const MARKUP_NUM = 115n;
export const MARKUP_DEN = 100n;
const FLAT_PRICE_ATOMIC = 2000n;

function free(id: string, name: string, contextLength: number, maxOutput = 16384): ModelSpec {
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
  };
}

export const MODELS: ModelSpec[] = [
  free("nvidia/nemotron-3-super-120b", "Nemotron 3.5 Super 120B (Free)", 131072),
  free("nvidia/nemotron-3-nano-omni-30b-a3b-reasoning", "Nemotron 3 Nano Omni (Free)", 256000),
  free("nvidia/nemotron-3.5-lightning", "Nemotron 3.5 Lightning (Free)", 1000000),
  free("nvidia/nemotron-3-ultra-550b", "Nemotron 3 Ultra 550B (Free)", 1000000),
  free("nvidia/nemotron-3.5-bolt", "Nemotron 3.5 Bolt (Free)", 131072),
  free("nvidia/muse-glimmer-30b", "Muse Glimmer 30B (Free)", 131072),
  free("nvidia/minimax-m3.1-flash", "MiniMax M3.1 Flash (Free)", 1048576),
  free("poolside/laguna-xs-2.1", "Poolside Laguna XS 2.1 (Free)", 131072),
];

export function findModel(id: string, network: Env): ModelSpec | undefined {
  return MODELS.find((m) => m.id === id && m.networks.includes(network));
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
    architecture: { modality: "text->text", input_modalities: ["text"], output_modalities: ["text"] },
    pricing,
  };
}
