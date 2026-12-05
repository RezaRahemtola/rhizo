import { Router } from "express";
import type { AgentState } from "../agent/state.js";
import type { Config, Env } from "../config.js";
import type { Db } from "../db/index.js";
import { DEFAULT_LIMITS } from "../agent/guards.js";
import { log } from "../log.js";
import { AAVE_POOL } from "../base/aave.js";
import { SAUCER_V1 } from "../treasury/saucerswap-v1.js";

export type TreasurySource = { get: () => Promise<AgentState | null> };

/** Caches one observation for `ttlMs`; a failed read returns the last good one. */
export function cachedTreasury(observe: () => Promise<AgentState>, ttlMs = 5 * 60_000, now: () => number = Date.now): TreasurySource {
  let last: AgentState | null = null;
  let at = -Infinity;
  let inFlight: Promise<void> | undefined;
  return {
    get: async () => {
      if (now() - at >= ttlMs) {
        inFlight ??= observe()
          .then((s) => {
            last = s;
          })
          .catch((e) => log.error(`[treasury] observe failed: ${e instanceof Error ? e.message : "unknown error"}`))
          .finally(() => {
            at = now();
            inFlight = undefined;
          });
        await inFlight;
      }
      return last;
    },
  };
}

type SwapRow = { id: number; ts: string; kind: "swap" | "bridge"; asset: string; amount: string; usdValue: number; txId: string | null; explorerUrl: string | null; decisionId: number | null; note: string | null };

type DefiRow = { id: number; ts: string; kind: "transfer" | "yield"; chain: string; asset: string; amount: string; usdValue: number; counterparty: string; txId: string | null; explorerUrl: string | null; note: string | null };

export function treasuryRoutes(cfg: Config, db: Db, sources: Partial<Record<Env, TreasurySource>> = {}): Router {
  const router = Router();
  router.get("/treasury", async (req, res) => {
    const env = req.query.env ?? "mainnet";
    if (env !== "mainnet" && env !== "testnet") {
      res.status(400).json({ error: "env must be mainnet or testnet" });
      return;
    }
    const agent = {
      enabled: cfg.agent.enabled && cfg.agent.networks.includes(env),
      dryRun: cfg.agent.dryRun,
      intervalMs: cfg.agent.intervalMs,
      model: cfg.agentModel,
      escalationModel: env === "mainnet" ? cfg.agentEscalationModel : null,
      stakingOnly: env === "testnet",
      limits: DEFAULT_LIMITS,
    };
    const source = sources[env];
    if (!source) {
      res.json({ state: null, swaps: [], defi: [], agent });
      return;
    }
    try {
      const state = await source.get();
      const swaps = db
        .prepare(
          `SELECT id, ts, kind, asset, amount, usd_value AS usdValue, tx_id AS txId, explorer_url AS explorerUrl, decision_id AS decisionId, note
           FROM ledger_entries WHERE env = ? AND kind IN ('swap', 'bridge') ORDER BY ts DESC, id DESC LIMIT 20`,
        )
        .all(env) as SwapRow[];
      const defi = db
        .prepare(
          `SELECT id, ts, kind, chain, asset, amount, usd_value AS usdValue, counterparty, tx_id AS txId, explorer_url AS explorerUrl, note
           FROM ledger_entries WHERE env = ? AND kind IN ('transfer', 'yield') AND counterparty IN (?, ?) ORDER BY ts DESC, id DESC LIMIT 20`,
        )
        .all(env, AAVE_POOL, SAUCER_V1[env].pair) as DefiRow[];
      // The full node list stays server-side; the page shows the best node and the staked one.
      const keep = new Set([state?.bestNodeId, state?.staking?.stakedNodeId].filter((n): n is number => typeof n === "number"));
      res.json({ state: state && { ...state, nodes: state.nodes.filter((n) => keep.has(n.nodeId)) }, swaps, defi, agent });
    } catch (err) {
      log.error(`[api] ${err instanceof Error ? err.message : "unknown error"}`);
      res.status(500).json({ error: "internal error" });
    }
  });
  return router;
}
