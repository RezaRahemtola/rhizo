import type { DecisionRow } from "../db/decisions.js";
import type { LedgerRow } from "../db/ledger.js";

const MAX_BYTES = 1024;
const ELLIPSIS = "…";
const TRUNCATABLE = ["why", "p", "g"] as const;

type Message = Record<string, unknown>;

const fits = (m: Message) => Buffer.byteLength(JSON.stringify(m), "utf8") <= MAX_BYTES;

function shorten(msg: Message, field: string): void {
  const points = Array.from(msg[field] as string);
  let lo = 0;
  let hi = points.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits({ ...msg, [field]: points.slice(0, mid).join("") + ELLIPSIS })) lo = mid;
    else hi = mid - 1;
  }
  msg[field] = points.slice(0, lo).join("") + ELLIPSIS;
}

// Drops null/undefined fields, then shortens `why`, `p` and finally any other string field (longest
// first) by code point until the UTF-8 size is within the HCS message budget.
function compact(m: Message): string {
  const msg: Message = Object.fromEntries(Object.entries(m).filter(([, v]) => v != null));
  const rest = Object.keys(msg)
    .filter((k) => typeof msg[k] === "string" && !(TRUNCATABLE as readonly string[]).includes(k))
    .sort((x, y) => (msg[y] as string).length - (msg[x] as string).length);
  for (const field of [...TRUNCATABLE, ...rest]) {
    if (fits(msg)) break;
    if (typeof msg[field] === "string") shorten(msg, field);
  }
  return JSON.stringify(msg);
}

// Reclassified rows carry the original message reference as "(was <topic>#<seq>)" in the note.
function correctionRef(note: string | null): string | undefined {
  return note?.match(/\(was (\d+\.\d+\.\d+#\d+)\)/)?.[1];
}

// One message per paid request: customer payment (with its asset and USD value when not USDC), upstream cost (Base tx, or "computed" when the
// cost comes from usage and is not linked yet), refund and margin.
// A sale cut off mid-request has no known cost: `uc` and `net` are omitted and `why` says so.
function encodeSale(row: LedgerRow): string {
  const cost = row.upstreamCost;
  return compact({
    v: 1,
    t: row.kind,
    ts: row.ts,
    id: row.id,
    env: row.env,
    paid: row.amount,
    // USDC sales omit both: paid and rf are USD. Otherwise paid and rf are in `asset` and usd is the paid USD value.
    asset: row.asset === "USDC" ? undefined : row.asset,
    usd: row.asset === "USDC" ? undefined : row.paidUsd,
    tx: row.txId,
    payer: row.counterparty,
    model: row.model,
    up: row.upstreamProvider,
    uc: cost,
    utx: row.upstreamTx ?? (cost !== null && Number(cost) > 0 ? "computed" : undefined),
    rf: row.refundAmount,
    rtx: row.refundTx,
    net: row.margin,
    st: row.saleStatus === "final" ? undefined : row.saleStatus,
    why: row.note,
    corr: correctionRef(row.note),
  });
}

export function encodeLedger(row: LedgerRow): string {
  if (row.kind === "sale" || row.kind === "owner_sale") return encodeSale(row);
  return compact({
    v: 1,
    t: row.kind,
    ts: row.ts,
    id: row.id,
    env: row.env,
    amt: row.amount,
    asset: row.asset,
    chain: row.chain,
    tx: row.txId,
    dec: row.decisionId,
    why: row.note,
    corr: correctionRef(row.note),
  });
}

function paramField(params: string | null, key: "px" | "edge"): number | undefined {
  if (!params) return undefined;
  try {
    const v = (JSON.parse(params) as Record<string, unknown> | null)?.[key];
    return typeof v === "number" ? v : undefined;
  } catch {
    return undefined;
  }
}

export function encodeDecision(row: DecisionRow): string {
  return compact({
    v: 1,
    t: "decision",
    ts: row.ts,
    id: row.id,
    env: row.env,
    act: row.action,
    cy: row.cycleId,
    st: row.step,
    p: row.params,
    px: paramField(row.params, "px"),
    edge: paramField(row.params, "edge"),
    g: row.guardResult,
    d: row.inputsDigest,
    m: row.model,
    esc: row.escalation ? 1 : undefined,
    dry: row.dry ? 1 : undefined,
    // Set when the message is published after its cycle ended, e.g. from a backlog.
    out: row.outcome,
    why: row.reasoning,
  });
}
