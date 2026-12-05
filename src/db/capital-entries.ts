import { z } from "zod";
import { sdkTxId } from "../dashboard/capital-detect.js";
import { basescanTx, hashscanTx, hyperliquidTx } from "../explorer.js";
import type { Db } from "./index.js";
import { insertEntry } from "./ledger.js";
import { log } from "../log.js";

const USD_ASSETS = new Set(["USDC", "USDT", "USD"]);

const entrySchema = z.object({
  env: z.enum(["testnet", "mainnet"]),
  chain: z.enum(["hedera", "base", "hyperliquid"]),
  asset: z.string().trim().min(1).transform((a) => a.toUpperCase()),
  amount: z.string().regex(/^\d+(\.\d+)?$/).refine((a) => Number(a) > 0, "amount must be positive"),
  tx: z.string().trim().min(1),
  direction: z.enum(["in", "out"]),
  note: z.string().optional(),
  usd: z.number().nonnegative().finite().optional(),
  /** On-chain time of the transaction; looked up in the background when absent. */
  ts: z.string().datetime({ offset: true }).optional(),
  /** Sender address, stored as the counterparty. */
  from: z.string().trim().min(1).optional(),
});

function explorer(e: z.infer<typeof entrySchema>): string {
  if (e.chain === "hedera") return hashscanTx(e.env, e.tx);
  return e.chain === "base" ? basescanTx(e.tx) : hyperliquidTx(e.tx);
}

/** Inserts missing capital rows from the CAPITAL_ENTRIES JSON; never throws. Returns the number inserted. */
export function recordCapitalEntries(db: Db, raw: string | undefined): number {
  if (!raw) return 0;
  let list: unknown;
  try {
    list = JSON.parse(raw);
  } catch {
    log.error("[capital] CAPITAL_ENTRIES is not valid JSON; ignored");
    return 0;
  }
  if (!Array.isArray(list)) {
    log.error("[capital] CAPITAL_ENTRIES must be a JSON array; ignored");
    return 0;
  }
  // Base hashes may be stored in another case by the Base capital detector.
  const exists = db.prepare(`SELECT 1 FROM ledger_entries WHERE env = ? AND lower(tx_id) = lower(?) AND asset = ? AND kind = ?`);
  let inserted = 0;
  list.forEach((item, i) => {
    try {
      const parsed = entrySchema.safeParse(item);
      if (!parsed.success) {
        log.error(`[capital] CAPITAL_ENTRIES[${i}] skipped: ${parsed.error.issues.map((x) => `${x.path.join(".")}: ${x.message}`).join("; ")}`);
        return;
      }
      const e = parsed.data;
      if (e.chain === "hedera") e.tx = sdkTxId(e.tx);
      const kind = e.direction === "in" ? "capital_in" : "capital_out";
      if (exists.get(e.env, e.tx, e.asset, kind)) return;
      const sign = e.direction === "in" ? 1 : -1;
      const stable = USD_ASSETS.has(e.asset);
      const usd = stable ? Number(e.amount) : (e.usd ?? 0);
      const note = [e.note, !stable && e.usd === undefined ? "usd not set" : undefined].filter(Boolean).join("; ");
      insertEntry(db, {
        env: e.env,
        kind,
        chain: e.chain,
        asset: e.asset,
        amount: `${e.direction === "in" ? "" : "-"}${e.amount}`,
        usdValue: sign * usd,
        txId: e.tx,
        explorerUrl: explorer(e),
        counterparty: e.from,
        ts: e.ts ? new Date(e.ts).toISOString() : undefined,
        tsOnChain: e.ts ? true : undefined,
        note: note || undefined,
      });
      inserted++;
    } catch (err) {
      log.error(`[capital] CAPITAL_ENTRIES[${i}] failed: ${err instanceof Error ? err.message : "unknown error"}`);
    }
  });
  if (inserted > 0) log.info(`[capital] recorded ${inserted} entr${inserted === 1 ? "y" : "ies"} from CAPITAL_ENTRIES`);
  return inserted;
}
