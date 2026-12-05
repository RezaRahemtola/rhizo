import type { Env } from "../config.js";
import type { Db } from "../db/index.js";
import type { GasDetails } from "./gas.js";

export const MAX_PNL_POINTS = 2000;

export type PnlPoint = {
  ts: string;
  kind: string;
  label: string;
  deltaUsd: number;
  cumulativeUsd: number;
};

export type PnlSeries = {
  env: Env;
  includeSetup: boolean;
  /** Net P&L before the first point: older events aggregated past the cap, plus gas not itemized. */
  startUsd: number;
  /** Events folded into startUsd because of the cap. */
  aggregatedEvents: number;
  capped: boolean;
  totalEvents: number;
  finalUsd: number;
  points: PnlPoint[];
};

type Event = { ts: string; order: number; kind: string; label: string; delta: number };

const round6 = (n: number) => Math.round(n * 1e6) / 1e6;
const COST_KINDS = new Set(["upstream_cost", "agent_inference_cost", "compute_cost", "hedera_fee", "trading_fee", "bridge"]);
const TRADE_KINDS = new Set(["trade_open", "trade_close", "trade_settlement"]);
const LABELS: Record<string, string> = {
  revenue: "Payment",
  sale: "Sale",
  refund: "Refund",
  upstream_cost: "Upstream cost",
  agent_inference_cost: "Agent reasoning",
  compute_cost: "Compute (Aleph)",
  hedera_fee: "Hedera fee",
  trading_fee: "Trading fee",
  bridge: "Bridge fee",
  swap: "Swap",
  yield: "Yield",
  trade_open: "Trade open",
  trade_close: "Trade close",
  trade_settlement: "Trade settlement",
};

/**
 * One event per ledger row that moves the summary's net (same inclusion rules as `summary`:
 * external sales and costs, reasoning, trading, swaps, yield; owner rows and capital excluded) plus one per gas
 * transaction. Summing every delta reproduces the summary's net minus gas. Setup gas is included only
 * when `includeSetup`.
 */
export function pnlSeries(db: Db, env: Env, gas: GasDetails | undefined, includeSetup: boolean): PnlSeries {
  const ownerReq = new Set(
    (db.prepare(`SELECT request_id FROM ledger_entries WHERE env = ? AND kind = 'owner_revenue' AND request_id IS NOT NULL`).all(env) as { request_id: string }[]).map(
      (r) => r.request_id,
    ),
  );
  const rows = db
    .prepare(
      `SELECT id, ts, kind, usd_value, upstream_cost, note, request_id, model FROM ledger_entries
       WHERE env = ? AND kind IN ('revenue','sale','refund','upstream_cost','agent_inference_cost','compute_cost','hedera_fee','trading_fee','bridge','swap','yield','trade_open','trade_close','trade_settlement')`,
    )
    .all(env) as { id: number; ts: string; kind: string; usd_value: number; upstream_cost: string | null; note: string | null; request_id: string | null; model: string | null }[];

  const events: Event[] = [];
  for (const r of rows) {
    let delta: number;
    if (r.kind === "revenue") delta = r.usd_value;
    else if (r.kind === "sale") delta = r.usd_value - (Number(r.upstream_cost) || 0);
    else if (r.kind === "refund") {
      if (r.note?.startsWith("owner payment")) continue;
      delta = -Math.abs(r.usd_value);
    } else if (COST_KINDS.has(r.kind)) {
      if (r.kind === "upstream_cost" && r.request_id !== null && ownerReq.has(r.request_id)) continue;
      delta = -Math.abs(r.usd_value);
    } else if (r.kind === "swap" || r.kind === "yield" || TRADE_KINDS.has(r.kind)) delta = r.usd_value;
    else continue;
    const label = r.kind === "sale" && r.model ? `Sale: ${r.model}` : (LABELS[r.kind] ?? r.kind);
    events.push({ ts: r.ts, order: r.id, kind: r.kind, label, delta });
  }

  let itemized = 0;
  let itemizedSetup = 0;
  (gas?.items ?? []).forEach((it, i) => {
    if (it.owner) return;
    const fee = Number(it.feeHbar) > 0 ? it.feeUsd : 0;
    if (it.setup) itemizedSetup += fee;
    else itemized += fee;
    if (fee === 0 || (it.setup && !includeSetup)) return;
    events.push({ ts: it.consensusTimestamp, order: -1 - i, kind: it.setup ? "setup_cost" : "gas", label: it.label, delta: -fee });
  });
  // Items are capped; the uncapped totals keep the final value equal to the summary's net.
  const unlisted = gas ? gas.operatingUsd - itemized + (includeSetup ? gas.setupUsd - itemizedSetup : 0) : 0;

  events.sort((a, b) => (a.ts === b.ts ? a.order - b.order : a.ts < b.ts ? -1 : 1));

  const cut = Math.max(0, events.length - MAX_PNL_POINTS);
  let run = -unlisted;
  for (const e of events.slice(0, cut)) run += e.delta;
  const startUsd = round6(run);
  const points = events.slice(cut).map((e): PnlPoint => {
    run += e.delta;
    return { ts: e.ts, kind: e.kind, label: e.label, deltaUsd: round6(e.delta), cumulativeUsd: round6(run) };
  });
  return {
    env,
    includeSetup,
    startUsd,
    aggregatedEvents: cut,
    capped: cut > 0,
    totalEvents: events.length,
    finalUsd: round6(run),
    points,
  };
}
