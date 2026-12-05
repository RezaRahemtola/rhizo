import type { Env } from "../config.js";
import { consensusIso } from "../dashboard/capital-detect.js";
import type { Db } from "./index.js";
import { log } from "../log.js";

const MIRROR: Record<Env, string> = {
  testnet: "https://testnet.mirrornode.hedera.com",
  mainnet: "https://mainnet.mirrornode.hedera.com",
};

export type CapitalBackfillDeps = {
  db: Db;
  baseRpcUrl: string;
  mirrorBase?: Partial<Record<Env, string>>;
  fetchImpl?: typeof fetch;
};

type Row = { id: number; env: Env; chain: string; tx_id: string; counterparty: string | null; ts_onchain: number | null };

/**
 * Sets ts to the on-chain time (and a Base row's missing counterparty to the tx sender) for capital rows
 * that have a tx id. Rows are marked ts_onchain only after a successful lookup, so a failed one is retried
 * on the next boot. Never throws. Returns the number of rows updated.
 */
export async function backfillCapitalRows(deps: CapitalBackfillDeps): Promise<number> {
  const { db } = deps;
  const doFetch = deps.fetchImpl ?? fetch;
  const rows = db
    .prepare(
      `SELECT id, env, chain, tx_id, counterparty, ts_onchain FROM ledger_entries
       WHERE kind IN ('capital_in', 'capital_out') AND tx_id IS NOT NULL
         AND ((chain = 'hedera' AND ts_onchain IS NULL) OR (chain = 'base' AND (ts_onchain IS NULL OR counterparty IS NULL)))
       ORDER BY id`,
    )
    .all() as Row[];
  const update = db.prepare(`UPDATE ledger_entries SET ts = COALESCE(@ts, ts), ts_onchain = COALESCE(@onchain, ts_onchain), counterparty = COALESCE(counterparty, @from) WHERE id = @id`);
  const rpc = async (method: string, params: unknown[]): Promise<any> => {
    const res = await doFetch(deps.baseRpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`rpc returned ${res.status}`);
    return (await res.json()).result ?? null;
  };

  let updated = 0;
  for (const r of rows) {
    try {
      if (r.chain === "hedera") {
        const base = (deps.mirrorBase?.[r.env] ?? MIRROR[r.env]).replace(/\/+$/, "");
        const m = r.tx_id.match(/^(\d+\.\d+\.\d+)@(\d+)\.(\d+)$/);
        if (!m) continue;
        const res = await doFetch(`${base}/api/v1/transactions/${m[1]}-${m[2]}-${m[3]}`, {
          headers: { accept: "application/json" },
          signal: AbortSignal.timeout(15_000),
        });
        if (!res.ok) throw new Error(`mirror node returned ${res.status}`);
        const txs = ((await res.json())?.transactions ?? []) as { consensus_timestamp?: string; nonce?: number }[];
        const ts = (txs.find((t) => (t.nonce ?? 0) === 0) ?? txs[0])?.consensus_timestamp;
        if (!ts) continue;
        update.run({ id: r.id, ts: consensusIso(ts), onchain: 1, from: null });
      } else {
        const tx = await rpc("eth_getTransactionByHash", [r.tx_id]);
        if (!tx?.blockNumber) continue;
        let ts: string | null = null;
        if (r.ts_onchain == null) {
          const block = await rpc("eth_getBlockByNumber", [tx.blockNumber, false]);
          if (block?.timestamp) ts = new Date(Number(BigInt(block.timestamp)) * 1000).toISOString();
        }
        update.run({ id: r.id, ts, onchain: ts ? 1 : null, from: typeof tx.from === "string" ? tx.from : null });
      }
      updated++;
    } catch (err) {
      log.error(`[capital] backfill of row ${r.id} failed: ${err instanceof Error ? err.message : "unknown error"}`);
    }
  }
  if (updated > 0) log.info(`[capital] backfilled on-chain time for ${updated} row(s)`);
  return updated;
}
