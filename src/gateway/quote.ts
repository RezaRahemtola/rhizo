import { createHash } from "node:crypto";
import type { Env } from "../config.js";
import { HttpError } from "./errors.js";
import type { ModelSpec } from "./models.js";
import { priceAtomic, quoteAtomic, type GatewayBody } from "./pricing.js";
import { log } from "../log.js";

/** Price of a request on a network. Metered models are priced from the upstream, whatever the network. */
export type Quote = ((body: GatewayBody, model: ModelSpec, env: Env) => Promise<bigint>) & {
  /** Drops a cached quote, e.g. after the upstream asked more than it. */
  invalidate?: (body: GatewayBody, model: ModelSpec) => void;
  /** The cached quote, if any, without probing. */
  peek?: (body: GatewayBody, model: ModelSpec) => bigint | undefined;
};

export type QuoterDeps = {
  /** The upstream's maximum for this body, in atomic USDC. */
  probe: (model: ModelSpec, body: GatewayBody) => Promise<bigint>;
  ttlMs?: number;
  now?: () => number;
  /** Probes allowed at once; cache misses beyond it get 429 without probing. */
  maxInFlight?: number;
};

const MAX_ENTRIES = 5000;

// The x402 price function runs again on the paid retry: the cache keeps that second quote equal to
// the first one, as long as the retry comes within the TTL.
export function createQuoter(deps: QuoterDeps): Quote {
  const ttl = deps.ttlMs ?? 5 * 60_000;
  const now = deps.now ?? Date.now;
  const maxInFlight = deps.maxInFlight ?? 4;
  const cache = new Map<string, { atomic: bigint; expires: number }>();
  let inFlight = 0;
  const keyOf = (body: GatewayBody, model: ModelSpec) =>
    createHash("sha256").update(`${model.upstream}\n${model.upstreamId}\n${JSON.stringify(body)}`).digest("hex");

  const quote: Quote = async (body, model, env) => {
    if (model.billing === "flat") return quoteAtomic(body, model, env);
    const key = keyOf(body, model);
    const t = now();
    const hit = cache.get(key);
    if (hit && hit.expires > t) return hit.atomic;
    if (inFlight >= maxInFlight) throw new HttpError(429, "too many requests being priced, retry shortly", "rate_limit_exceeded");
    let upstream: bigint;
    inFlight++;
    try {
      upstream = await deps.probe(model, body);
    } catch (err) {
      log.error(`[quote] ${model.id} probe failed: ${err instanceof Error ? err.message : "unknown error"}`);
      throw new HttpError(503, "could not price this request upstream, try again later", "service_unavailable");
    } finally {
      inFlight--;
    }
    const atomic = priceAtomic(upstream);
    if (cache.size >= MAX_ENTRIES) {
      for (const [k, v] of cache) if (v.expires <= t) cache.delete(k);
      if (cache.size >= MAX_ENTRIES) cache.delete(cache.keys().next().value!);
    }
    cache.set(key, { atomic, expires: t + ttl });
    return atomic;
  };
  quote.invalidate = (body, model) => void cache.delete(keyOf(body, model));
  quote.peek = (body, model) => {
    if (model.billing === "flat") return undefined;
    const hit = cache.get(keyOf(body, model));
    return hit && hit.expires > now() ? hit.atomic : undefined;
  };
  return quote;
}

/** Quotes from the catalog prices alone; for tests and setups without an upstream probe. */
export const catalogQuote: Quote = async (body, model, env) => quoteAtomic(body, model, env);
