import type { Db } from "../db/index.js";
import { isOwner } from "../db/capital.js";
import { formatUsdc, insertEntry } from "../db/ledger.js";
import { basescanTx } from "../explorer.js";
import { START_MARGIN_MS, createTransferScanner, measureBlockMs, resumeBlock, type LinkerClient } from "./upstream-linker.js";

/**
 * Owner capital on Base, from USDC Transfer logs: owner EVM address -> agent is capital_in, agent -> owner
 * EVM address is capital_out. One row per tx hash and direction (logs of one tx are summed); a tx already
 * in the ledger (CAPITAL_ENTRIES, or a sale/cost row) is skipped. Mainnet only.
 */
// Blocks this recent may still get a sale or cost row; the scan stops before them.
const SETTLE_MS = 2 * 60_000;
const FIRST_RUN_WINDOW_MS = 3 * 24 * 3600_000;

export type BaseCapitalDeps = {
  db: Db;
  publicClient: LinkerClient;
  address: `0x${string}`;
  ownerAddresses: readonly string[];
  /** Largest eth_getLogs block span; halves on a failed request, grows back after successes. */
  maxRange?: number;
  /** When the agent wallet was created (TEE enclave key, made at boot): the first scan starts START_MARGIN_MS before it. */
  walletCreatedAtMs?: number;
  now?: () => number;
  /** Caps block ranges per run; the cursor lets the next run continue. */
  maxRequests?: number;
  intervalMs?: number;
};

export function createBaseCapitalDetector(deps: BaseCapitalDeps) {
  const { db, publicClient } = deps;
  const agent = deps.address.toLowerCase();
  const scan = createTransferScanner(publicClient, deps.maxRange ?? 5000);
  const getCursor = () => (db.prepare(`SELECT block FROM base_capital_cursor WHERE env = 'mainnet'`).get() as { block: number } | undefined)?.block;
  const setCursor = db.prepare(
    `INSERT INTO base_capital_cursor (env, block) VALUES ('mainnet', ?) ON CONFLICT(env) DO UPDATE SET block = excluded.block`,
  );
  // tx ids of Base rows may be any case (CAPITAL_ENTRIES is typed by hand).
  const known = db.prepare(
    `SELECT 1 FROM ledger_entries WHERE env = 'mainnet'
       AND (lower(tx_id) = ? OR lower(upstream_tx) = ? OR lower(refund_tx) = ?)`,
  );

  /** At most FIRST_RUN_WINDOW_MS behind the head; for a wallet of known age, from just before its creation. */
  function firstBlock(head: number, blockMs: number): number {
    let windowMs = FIRST_RUN_WINDOW_MS;
    if (deps.walletCreatedAtMs !== undefined) windowMs = Math.min(windowMs, Math.max(0, (deps.now ?? Date.now)() - deps.walletCreatedAtMs) + START_MARGIN_MS);
    return Math.max(0, head - Math.ceil(windowMs / blockMs));
  }

  /** Scans up to the settled head; returns the number of rows recorded. Throws on RPC failure. */
  async function run(): Promise<number> {
    if (!deps.ownerAddresses.some((o) => /^0x[0-9a-f]{40}$/i.test(o))) return 0;
    const head = Number(await publicClient.getBlockNumber());
    const blockMs = await measureBlockMs(publicClient, head);
    const settled = head - Math.ceil(SETTLE_MS / blockMs);
    const cursor = getCursor();
    const from = cursor === undefined ? firstBlock(head, blockMs) : resumeBlock(cursor, settled, blockMs);
    let recorded = 0;
    await scan({
      filters: [{ to: deps.address }, { from: deps.address }],
      from,
      head: settled,
      maxRequests: deps.maxRequests ?? 20,
      onChunk: ({ logs, toBlock }) =>
        db.transaction(() => {
          type Hit = { kind: "capital_in" | "capital_out"; counterparty: string; atomic: bigint; tsMs: number };
          const hits = new Map<string, Hit>();
          for (const l of logs) {
            const src = l.args.from?.toLowerCase();
            const dst = l.args.to?.toLowerCase();
            if (!l.transactionHash || !src || !dst || l.args.value == null || src === dst) continue;
            const kind =
              dst === agent && isOwner(deps.ownerAddresses, src) ? "capital_in" : src === agent && isOwner(deps.ownerAddresses, dst) ? "capital_out" : undefined;
            if (!kind) continue;
            const key = `${l.transactionHash.toLowerCase()}:${kind}`;
            const h = hits.get(key);
            if (h) h.atomic += l.args.value;
            else hits.set(key, { kind, counterparty: kind === "capital_in" ? src : dst, atomic: l.args.value, tsMs: l.tsMs });
          }
          for (const [key, h] of hits) {
            const tx = key.slice(0, key.indexOf(":"));
            if (known.get(tx, tx, tx)) continue;
            const sign = h.kind === "capital_in" ? 1n : -1n;
            const amount = formatUsdc(sign * h.atomic);
            insertEntry(db, {
              ts: new Date(h.tsMs).toISOString(),
              tsOnChain: true,
              env: "mainnet",
              kind: h.kind,
              chain: "base",
              asset: "USDC",
              amount,
              usdValue: Number(amount),
              counterparty: h.counterparty,
              txId: tx,
              explorerUrl: basescanTx(tx),
              note: "owner capital (auto-detected)",
            });
            recorded++;
          }
          setCursor.run(toBlock + 1);
        })(),
    });
    return recorded;
  }

  return { run };
}
