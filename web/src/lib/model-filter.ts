// Pure helpers, also imported by the API's test suite: keep this file free of imports.

export type Network = "testnet" | "mainnet";

export type ModelLike = {
  id: string;
  name: string;
  context_length: number;
  architecture?: { input_modalities?: string[]; output_modalities?: string[] };
  supported_parameters?: string[];
  rhizo?: { networks?: Network[]; upstream_billing?: "usage" | "max_tokens" };
  pricing: { request?: string; prompt?: string; completion?: string; per_image?: string; per_1k_chars?: string };
};

export type ModelType = "chat" | "image" | "speech";

export type Capability = "vision" | "tools" | "reasoning";
export type BillingKind = "free" | "usage" | "max_tokens" | "per_image" | "per_char";
export type SortKey = "name" | "price" | "context";
export type SortDir = "asc" | "desc";

export const PROVIDER_LABELS: Record<string, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  google: "Google",
  xai: "xAI",
  deepseek: "DeepSeek",
  qwen: "Qwen",
  zai: "Z.ai",
  moonshot: "Moonshot",
  minimax: "MiniMax",
  mistral: "Mistral",
  nvidia: "NVIDIA",
  xiaomi: "Xiaomi",
  tencent: "Tencent",
  poolside: "Poolside",
  bytedance: "ByteDance",
  elevenlabs: "ElevenLabs",
  hexgrad: "Hexgrad",
  alibaba: "Alibaba",
  stepfun: "StepFun",
  thinkingmachines: "Thinking Machines",
};

export function providerOf(id: string): string {
  const slash = id.indexOf("/");
  return slash > 0 ? id.slice(0, slash) : id;
}

export function providerLabel(provider: string): string {
  return PROVIDER_LABELS[provider] ?? provider.charAt(0).toUpperCase() + provider.slice(1);
}

export function capabilitiesOf(m: ModelLike): Capability[] {
  const out: Capability[] = [];
  if (m.architecture?.input_modalities?.includes("image")) out.push("vision");
  if (m.supported_parameters?.includes("tools")) out.push("tools");
  if (m.supported_parameters?.includes("reasoning")) out.push("reasoning");
  return out;
}

export function typeOf(m: ModelLike): ModelType {
  const out = m.architecture?.output_modalities;
  return out?.includes("image") ? "image" : out?.includes("audio") ? "speech" : "chat";
}

/** `free`: flat price per request, the upstream costs nothing. */
export function billingOf(m: ModelLike): BillingKind {
  if (typeOf(m) === "image") return "per_image";
  if (typeOf(m) === "speech") return "per_char";
  if (m.pricing.request !== undefined) return "free";
  return m.rhizo?.upstream_billing === "max_tokens" ? "max_tokens" : "usage";
}

export function onNetwork(m: ModelLike, env: Network): boolean {
  return !m.rhizo?.networks || m.rhizo.networks.includes(env);
}

export type ModelFilter = {
  env: Network;
  query?: string;
  /** Empty means every type. */
  types?: readonly ModelType[];
  /** Empty means every provider. */
  providers?: readonly string[];
  /** A model must have all of them. */
  capabilities?: readonly Capability[];
  /** Empty means every billing kind. */
  billing?: readonly BillingKind[];
};

export function filterModels<M extends ModelLike>(models: readonly M[], f: ModelFilter): M[] {
  const q = f.query?.trim().toLowerCase() ?? "";
  return models.filter((m) => {
    if (!onNetwork(m, f.env)) return false;
    if (f.types?.length && !f.types.includes(typeOf(m))) return false;
    if (q && !m.name.toLowerCase().includes(q) && !m.id.toLowerCase().includes(q)) return false;
    if (f.providers?.length && !f.providers.includes(providerOf(m.id))) return false;
    if (f.capabilities?.length) {
      const caps = capabilitiesOf(m);
      if (!f.capabilities.every((c) => caps.includes(c))) return false;
    }
    if (f.billing?.length && !f.billing.includes(billingOf(m))) return false;
    return true;
  });
}

/** USD per 1M input plus output tokens, per image or per 1k characters; flat models rank below every metered one. */
export function priceRank(m: ModelLike): number {
  if (m.pricing.per_image !== undefined) return Number(m.pricing.per_image);
  if (m.pricing.per_1k_chars !== undefined) return Number(m.pricing.per_1k_chars);
  if (m.pricing.request !== undefined) return -1;
  return (Number(m.pricing.prompt ?? 0) + Number(m.pricing.completion ?? 0)) * 1e6;
}

export function sortModels<M extends ModelLike>(models: readonly M[], key: SortKey, dir: SortDir): M[] {
  const sign = dir === "asc" ? 1 : -1;
  const value = (m: M) => (key === "price" ? priceRank(m) : key === "context" ? m.context_length : 0);
  return [...models].sort((a, b) => {
    const d = key === "name" ? a.name.localeCompare(b.name) : value(a) - value(b);
    return d !== 0 ? sign * d : a.name.localeCompare(b.name);
  });
}

/** The listed ids available on `env`, in that order, topped up with other chat models of `env` to `size`. */
export function featuredModels<M extends ModelLike>(models: readonly M[], env: Network, ids: readonly string[], size: number): M[] {
  const live = models.filter((m) => onNetwork(m, env) && typeOf(m) === "chat");
  const picked = ids.flatMap((id) => live.find((m) => m.id === id) ?? []);
  for (const m of live) {
    if (picked.length >= size) break;
    if (!picked.includes(m)) picked.push(m);
  }
  return picked.slice(0, size);
}
