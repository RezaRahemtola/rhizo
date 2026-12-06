import { Router, type RequestHandler, type Response } from "express";
import type { Config, Env } from "../config.js";
import { executedStakes, listDecisions, type DecisionRow, type ExecutedStake } from "../db/decisions.js";
import type { Db } from "../db/index.js";
import { capitalBreakdown, listEntries, summary, type LedgerRow } from "../db/ledger.js";
import type { BaseBalanceReader } from "../base/balance.js";
import type { GasByEnv, GasItem } from "./gas.js";
import { FLAT_PRICE_ATOMIC } from "../gateway/models.js";
import { pnlSeries } from "./pnl.js";
import { FACILITATOR_URL, USDC_ID } from "../gateway/x402.js";
import { log } from "../log.js";

const MIRROR_NODE: Record<Env, string> = {
  testnet: "https://testnet.mirrornode.hedera.com",
  mainnet: "https://mainnet.mirrornode.hedera.com",
};
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

// Echoes the request origin only when listed; never applied to the paid POST route.
export function corsFor(allowed: string[]): RequestHandler {
  return (req, res, next) => {
    const origin = req.header("origin");
    const ok = origin !== undefined && allowed.includes(origin);
    if (ok) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.vary("Origin");
    }
    if (req.method !== "OPTIONS") return next();
    if (ok) {
      res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
      const reqHeaders = req.header("access-control-request-headers");
      if (reqHeaders) res.setHeader("Access-Control-Allow-Headers", reqHeaders);
      res.setHeader("Access-Control-Max-Age", "600");
    }
    res.status(204).end();
  };
}

class BadRequest extends Error {}

function hcsLinks(env: Env, topic: string | null, seq: number | null) {
  if (!topic) return { hcsExplorerUrl: null, hcsMirrorUrl: null };
  return {
    hcsExplorerUrl: `https://hashscan.io/${env}/topic/${topic}`,
    hcsMirrorUrl: seq == null ? null : `${MIRROR_NODE[env]}/api/v1/topics/${topic}/messages/${seq}`,
  };
}

const entryJson = <T extends Pick<LedgerRow, "env" | "hcsTopic" | "hcsSeq">>(r: T) => ({ ...r, ...hcsLinks(r.env, r.hcsTopic, r.hcsSeq) });
const decisionJson = (r: DecisionRow) => ({ ...r, ...hcsLinks(r.env, r.hcsTopic, r.hcsSeq) });

function intParam(v: unknown, name: string, def: number, min: number, max: number): number {
  if (v === undefined) return def;
  if (typeof v !== "string" || !/^\d+$/.test(v)) throw new BadRequest(`${name} must be a non-negative integer`);
  return Math.min(Math.max(Number(v), min), max);
}

type SyntheticRow = Omit<LedgerRow, "kind"> & { kind: "setup_cost" | "staking"; /** Mirror transaction name. */ gasType: string };

// Synthetic rows from the mirror node; never stored or published. Negative ids cannot collide with DB ids;
// `id` numbers items oldest-first so existing rows keep their id as newer ones arrive.
// A staking row points at its decision: `decisionId` plus the decision's HCS topic and sequence.
function syntheticRow(it: GasItem, env: Env, id: number, stake?: ExecutedStake): SyntheticRow {
  return {
    id,
    ts: it.consensusTimestamp,
    env,
    kind: stake ? "staking" : "setup_cost",
    chain: "hedera",
    asset: "HBAR",
    amount: `-${it.feeHbar}`,
    usdValue: -it.feeUsd,
    counterparty: null,
    txId: it.txId,
    explorerUrl: it.explorerUrl,
    linkStatus: "linked",
    requestId: null,
    decisionId: stake?.decisionId ?? null,
    note: it.label,
    gasType: it.type,
    hcsTopic: stake?.hcsTopic ?? null,
    hcsSeq: stake?.hcsSeq ?? null,
    model: null,
    upstreamProvider: null,
    upstreamCost: null,
    upstreamTx: null,
    upstreamExplorerUrl: null,
    upstreamLink: null,
    refundAmount: null,
    refundTx: null,
    refundExplorerUrl: null,
    margin: null,
    saleStatus: null,
    paidUsd: null,
  };
}

function syntheticRows(items: GasItem[], env: Env, stakes: Map<string, ExecutedStake>): SyntheticRow[] {
  const picked = items.filter((i) => Number(i.feeHbar) > 0 && (i.setup || stakes.has(i.txId)));
  return picked.map((it, i) => syntheticRow(it, env, -(picked.length - i), it.setup ? undefined : stakes.get(it.txId)));
}

/** Merges synthetic rows into the newest-first DB order before paging, so offsets stay consistent. */
export function mergeEntries(dbRows: LedgerRow[], setup: SyntheticRow[], limit: number, offset: number): (LedgerRow | SyntheticRow)[] {
  const merged = [...dbRows, ...setup].sort((a, b) => (a.ts === b.ts ? 0 : a.ts < b.ts ? 1 : -1));
  return merged.slice(offset, offset + limit);
}

const round6 = (n: number) => Math.round(n * 1e6) / 1e6;

export function dashboardRoutes(cfg: Config, db: Db, gas?: GasByEnv, baseBalance?: BaseBalanceReader): Router {
  const router = Router();
  const enabled = cfg.enabledNetworks;

  const envOf = (v: unknown): Env => {
    if (v === undefined) return enabled[0] ?? "testnet";
    if (typeof v === "string" && (enabled as string[]).includes(v)) return v as Env;
    throw new BadRequest(`env must be one of: ${enabled.join(", ")}`);
  };

  const wrap =
    (fn: (q: Record<string, unknown>) => unknown): RequestHandler =>
    (req, res) => {
      try {
        res.json(fn(req.query));
      } catch (err) {
        if (err instanceof BadRequest) {
          res.status(400).json({ error: err.message });
          return;
        }
        log.error(`[api] ${err instanceof Error ? err.message : "unknown error"}`);
        res.status(500).json({ error: "internal error" });
      }
    };

  router.get(
    "/summary",
    wrap((q) => {
      const env = envOf(q.env);
      const s = summary(db, env);
      const gasUsd = gas?.[env]?.current() ?? null;
      const gasHbar = gas?.[env]?.currentHbar() ?? null;
      const d = gas?.[env]?.details?.();
      const operatingGasUsd = d ? d.operatingUsd : null;
      const ownerGasUsd = d ? d.ownerUsd : null;
      const ownerCostUsd = round6(s.ownerCostUsd + (ownerGasUsd ?? 0));
      return {
        ...s,
        ownerGasUsd,
        ownerGasHbar: d ? d.ownerHbar : null,
        ownerCostUsd,
        ownerNetUsd: round6(s.ownerRevenueUsd - ownerCostUsd),
        capitalBreakdown: capitalBreakdown(db, env),
        gasUsd,
        gasHbar,
        netAfterGasUsd: gasUsd === null ? null : round6(s.netUsd - gasUsd),
        setupGasUsd: d ? d.setupUsd : null,
        setupGasHbar: d ? d.setupHbar : null,
        operatingGasUsd,
        operatingGasHbar: d ? d.operatingHbar : null,
        netAfterOperatingGasUsd: operatingGasUsd === null ? null : round6(s.netUsd - operatingGasUsd),
      };
    }),
  );
  router.get(
    "/gas",
    wrap((q) => {
      const env = envOf(q.env);
      const d = gas?.[env]?.details?.();
      return d ?? { totalHbar: null, totalUsd: null, count: 0, categories: [], items: [], truncated: false };
    }),
  );
  router.get(
    "/pnl",
    wrap((q) => {
      const env = envOf(q.env);
      if (q.includeSetup !== undefined && q.includeSetup !== "true" && q.includeSetup !== "false") throw new BadRequest("includeSetup must be true or false");
      return pnlSeries(db, env, gas?.[env]?.details?.(), q.includeSetup !== "false");
    }),
  );
  // Mirror node reads for browsers the public mirror node throttles; only these two paths, cached briefly.
  const mirrorCache = new Map<string, { at: number; status: number; body: string }>();
  const ENTITY_ID = /^0\.0\.\d{1,12}$/;
  const mirrorProxy = async (env: Env, path: string, res: Response) => {
    const url = `${MIRROR_NODE[env]}${path}`;
    const hit = mirrorCache.get(url);
    if (hit && Date.now() - hit.at < 10_000) {
      res.status(hit.status).type("application/json").send(hit.body);
      return;
    }
    try {
      const up = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(10_000) });
      const body = await up.text();
      if (mirrorCache.size > 200) mirrorCache.clear();
      if (up.ok) mirrorCache.set(url, { at: Date.now(), status: up.status, body });
      res.status(up.ok ? 200 : 502).type("application/json").send(up.ok ? body : JSON.stringify({ error: `mirror node returned ${up.status}` }));
    } catch (err) {
      log.warn(`[api] mirror proxy ${url}: ${err instanceof Error ? err.message : "unknown error"}`);
      res.status(502).json({ error: "mirror node unreachable" });
    }
  };
  router.get("/mirror/:env/topics/:topic/messages", async (req, res) => {
    try {
      const env = envOf(req.params.env);
      if (!ENTITY_ID.test(req.params.topic)) throw new BadRequest("topic must be 0.0.N");
      const limit = intParam(req.query.limit, "limit", 25, 1, 100);
      await mirrorProxy(env, `/api/v1/topics/${req.params.topic}/messages?order=desc&limit=${limit}`, res);
    } catch (err) {
      if (err instanceof BadRequest) res.status(400).json({ error: err.message });
      else res.status(500).json({ error: "internal error" });
    }
  });
  router.get("/mirror/:env/accounts/:account", async (req, res) => {
    try {
      const env = envOf(req.params.env);
      if (!ENTITY_ID.test(req.params.account)) throw new BadRequest("account must be 0.0.N");
      await mirrorProxy(env, `/api/v1/accounts/${req.params.account}?transactions=false`, res);
    } catch (err) {
      if (err instanceof BadRequest) res.status(400).json({ error: err.message });
      else res.status(500).json({ error: "internal error" });
    }
  });
  router.get("/balances", async (req, res) => {
    try {
      const env = envOf(req.query.env);
      res.json({ base: env === "mainnet" && baseBalance ? await baseBalance.get() : null });
    } catch (err) {
      if (err instanceof BadRequest) {
        res.status(400).json({ error: err.message });
        return;
      }
      log.error(`[api] ${err instanceof Error ? err.message : "unknown error"}`);
      res.status(500).json({ error: "internal error" });
    }
  });
  router.get(
    "/entries",
    wrap((q) => {
      const env = envOf(q.env);
      const limit = intParam(q.limit, "limit", DEFAULT_LIMIT, 1, MAX_LIMIT);
      const offset = intParam(q.offset, "offset", 0, 0, Number.MAX_SAFE_INTEGER);
      const setup = syntheticRows(gas?.[env]?.details?.()?.items ?? [], env, executedStakes(db, env));
      if (setup.length === 0) return listEntries(db, env, limit, offset).map(entryJson);
      return mergeEntries(listEntries(db, env, limit + offset, 0), setup, limit, offset).map(entryJson);
    }),
  );
  router.get(
    "/decisions",
    wrap((q) => {
      const env = envOf(q.env);
      const limit = intParam(q.limit, "limit", DEFAULT_LIMIT, 1, MAX_LIMIT);
      const offset = intParam(q.offset, "offset", 0, 0, Number.MAX_SAFE_INTEGER);
      return listDecisions(db, env, limit, offset).map(decisionJson);
    }),
  );
  router.get("/positions", wrap(() => []));
  router.get(
    "/info",
    wrap(() => {
      return {
        networks: enabled.flatMap((env) => {
          const account = cfg.hedera[env]?.account;
          if (!account) return [];
          return [
            {
              env,
              account,
              ledgerTopic: cfg.hcs[env]?.ledgerTopic,
              decisionsTopic: cfg.hcs[env]?.decisionsTopic,
              usdcToken: USDC_ID[env],
              facilitator: FACILITATOR_URL[env],
              pricePerRequestUsd: Number(FLAT_PRICE_ATOMIC[env]) / 1e6,
            },
          ];
        }),
        // Highest enabled network's flat price; each network entry has its own.
        pricePerRequestUsd: Math.max(0, ...enabled.map((e) => Number(FLAT_PRICE_ATOMIC[e]) / 1e6)),
        publicUrl: cfg.publicUrl,
        mirrorNode: MIRROR_NODE,
      };
    }),
  );

  return router;
}
