import type { Env } from "../config.js";
import type { Db } from "../db/index.js";
import { sdkTxId } from "./gas.js";
import { log } from "../log.js";

const MIRROR: Record<Env, string> = { testnet: "https://testnet.mirrornode.hedera.com", mainnet: "https://mainnet.mirrornode.hedera.com" };

export type OwnerTxDeps = {
  /** Defaults to the public mirror node for `env`. */
  mirrorBase?: string;
  fetchImpl?: typeof fetch;
};

type MirrorMessage = {
  consensus_timestamp?: string;
  chunk_info?: { initial_transaction_id?: string | { account_id?: string; transaction_valid_start?: string; nanos?: number; seconds?: number } | null } | null;
};

async function getJson(doFetch: typeof fetch, url: string): Promise<any> {
  const res = await doFetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`mirror node returned ${res.status} for ${url}`);
  return res.json();
}

/** The submit transaction of one topic message, in SDK form; undefined when the mirror cannot say. */
export async function resolveSubmitTx(base: string, topic: string, seq: number, doFetch: typeof fetch): Promise<string | undefined> {
  const msg = (await getJson(doFetch, `${base}/api/v1/topics/${topic}/messages/${seq}`)) as MirrorMessage;
  const initial = msg.chunk_info?.initial_transaction_id;
  if (typeof initial === "string" && initial) return sdkTxId(initial);
  if (initial && typeof initial === "object" && initial.account_id && initial.transaction_valid_start) return sdkTxId(`${initial.account_id}@${initial.transaction_valid_start}`);
  // Unchunked messages carry no chunk_info: the transaction sharing the message's consensus timestamp is the submit.
  if (!msg.consensus_timestamp) return undefined;
  const txs = (await getJson(doFetch, `${base}/api/v1/transactions?timestamp=${msg.consensus_timestamp}`))?.transactions as { transaction_id?: string; name?: string }[] | undefined;
  const hit = txs?.find((t) => t.name === "CONSENSUSSUBMITMESSAGE" && t.transaction_id);
  return hit?.transaction_id ? sdkTxId(hit.transaction_id) : undefined;
}

// Rows whose cost is owner usage: sale refunds, and the HCS message of every owner row. Legacy refunds to
// owner payers carry the owner payment note.
const OWNER_ROWS = `(kind IN ('owner_sale', 'owner_revenue') OR (kind = 'refund' AND note LIKE 'owner payment%'))`;

/**
 * Normalized ids of the Hedera transactions the agent paid for because of owner usage. HCS submit ids come
 * from `hcs_tx`; for rows published before it was stored they are resolved through the mirror node once and
 * written back, so later calls are database reads only. A failed lookup is retried on the next call.
 */
export async function ownerTxIds(db: Db, env: Env, deps: OwnerTxDeps = {}): Promise<Set<string>> {
  const base = (deps.mirrorBase ?? MIRROR[env]).replace(/\/+$/, "");
  const doFetch = deps.fetchImpl ?? fetch;
  const out = new Set<string>();
  const rows = db
    .prepare(`SELECT id, refund_tx, hcs_topic, hcs_seq, hcs_tx FROM ledger_entries WHERE env = ? AND ${OWNER_ROWS} AND (refund_tx IS NOT NULL OR hcs_seq IS NOT NULL)`)
    .all(env) as { id: number; refund_tx: string | null; hcs_topic: string | null; hcs_seq: number | null; hcs_tx: string | null }[];
  for (const r of rows) {
    if (r.refund_tx) out.add(sdkTxId(r.refund_tx));
    if (r.hcs_tx) out.add(sdkTxId(r.hcs_tx));
    else if (r.hcs_topic && r.hcs_seq !== null) {
      try {
        const tx = await resolveSubmitTx(base, r.hcs_topic, r.hcs_seq, doFetch);
        if (!tx) continue;
        db.prepare(`UPDATE ledger_entries SET hcs_tx = ? WHERE id = ?`).run(tx, r.id);
        out.add(tx);
      } catch (err) {
        log.error(`[gas] owner message lookup failed: ${err instanceof Error ? err.message : "unknown error"}`);
      }
    }
  }
  return out;
}
