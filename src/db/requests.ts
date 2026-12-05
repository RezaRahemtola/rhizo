import type { Env } from "../config.js";
import type { Db } from "./index.js";

export type RequestStatus = "pending" | "ok" | "upstream_error" | "timeout";

export type RequestInput = {
  id: string;
  ts?: string;
  env: Env;
  payer?: string;
  model: string;
  provider?: string;
  /** Decimal USDC string. */
  price: string;
};

export type RequestUpdate = {
  payer?: string;
  model?: string;
  promptTokens?: number;
  completionTokens?: number;
  upstreamCost?: number;
  status?: RequestStatus;
  settleTx?: string;
  refundTx?: string;
};

export function insertRequest(db: Db, r: RequestInput): void {
  db.prepare(
    `INSERT INTO requests (id, ts, env, payer, model, provider, price)
     VALUES (@id, @ts, @env, @payer, @model, @provider, @price)`,
  ).run({
    id: r.id,
    ts: r.ts ?? new Date().toISOString(),
    env: r.env,
    payer: r.payer ?? null,
    model: r.model,
    provider: r.provider ?? null,
    price: r.price,
  });
}

const COLUMNS: Record<keyof RequestUpdate, string> = {
  payer: "payer",
  model: "model",
  promptTokens: "prompt_tokens",
  completionTokens: "completion_tokens",
  upstreamCost: "upstream_cost",
  status: "status",
  settleTx: "settle_tx",
  refundTx: "refund_tx",
};

// Only the keys present in `patch` are written.
export function updateRequest(db: Db, id: string, patch: RequestUpdate): void {
  const keys = (Object.keys(patch) as (keyof RequestUpdate)[]).filter((k) => patch[k] !== undefined && k in COLUMNS);
  if (keys.length === 0) return;
  const set = keys.map((k) => `${COLUMNS[k]} = @${k}`).join(", ");
  db.prepare(`UPDATE requests SET ${set} WHERE id = @id`).run({ ...patch, id });
}

export function getRequest(db: Db, id: string): Record<string, unknown> | undefined {
  return db.prepare(`SELECT * FROM requests WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
}
