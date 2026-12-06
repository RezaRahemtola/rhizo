import { parseAbiItem, type PublicClient } from "viem";
import type { Db } from "../db/index.js";
import { basescanTx } from "../explorer.js";
import { BASE_USDC } from "./balance.js";
import { log } from "../log.js";

/**
 * Links computed-cost sales and agent inference costs (x402 `upto` settles in the background, so no upstream tx is known at
 * sale time), and Aleph credit purchases and their upstream_cost losses (the credits endpoint returns no settle tx), to the Base USDC transfer that paid them. Matching is on the Transfer event (from the
 * agent, amount == cost, to == payTo), never on the tx sender: Permit2 or a facilitator may submit it.
 * Database only: the sale was already published to HCS once with its cost.
 */
export const TRANSFER = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");

const MIN_AGE_MS = 60_000;
const MATCH_WINDOW_MS = 30 * 60_000;
// Credit purchases, agent inference and upstream losses are paid on Base before the row is booked.
const PAID_FIRST_LEAD_MS = 5 * 60_000;
const UNMATCHED_AFTER_MS = 24 * 3600_000;
const KEEP_TRANSFERS_MS = 3 * 24 * 3600_000;
// Block time is measured on-chain (Base produced 2 s blocks, then 200 ms ones); this is only the fallback.
const FALLBACK_BLOCK_MS = 2000;
const BLOCK_SAMPLE = 10_000;
export const START_MARGIN_MS = 10 * 60_000;
// Public RPCs sometimes answer getLogs with an empty list for blocks they have; every pass rescans this long
// behind the head so a transfer missed once is still found. Stored transfers are deduplicated.
const RESCAN_MS = 60 * 60_000;
const MAX_BACKOFF_MS = 30 * 60_000;
const MIN_RANGE = 50;
const GROW_AFTER = 3;

export type TransferLog = {
  blockNumber: bigint | null;
  transactionHash: `0x${string}` | null;
  logIndex: number | null;
  args: { from?: `0x${string}`; to?: `0x${string}`; value?: bigint };
};

export type TransferFilter = { from?: `0x${string}`; to?: `0x${string}` };

export type LinkerClient = {
  getBlockNumber: () => Promise<bigint>;
  getBlock: (a: { blockNumber: bigint }) => Promise<{ timestamp: bigint }>;
  getLogs: (a: {
    address: `0x${string}`;
    event: typeof TRANSFER;
    args: TransferFilter;
    fromBlock: bigint;
    toBlock: bigint;
  }) => Promise<TransferLog[]>;
};

export async function measureBlockMs(client: LinkerClient, head: number): Promise<number> {
  try {
    const [a, b] = await Promise.all([
      client.getBlock({ blockNumber: BigInt(head - BLOCK_SAMPLE) }),
      client.getBlock({ blockNumber: BigInt(head) }),
    ]);
    const ms = (Number(b.timestamp - a.timestamp) * 1000) / BLOCK_SAMPLE;
    return ms > 0 ? ms : FALLBACK_BLOCK_MS;
  } catch {
    return FALLBACK_BLOCK_MS;
  }
}

/** First block of a pass that resumes at `cursor`: never later than RESCAN_MS behind the head. */
export function resumeBlock(cursor: number, head: number, blockMs: number): number {
  return Math.max(0, Math.min(cursor, head - Math.ceil(RESCAN_MS / blockMs)));
}

/** Logs of one block range, with each log's block time in ms. */
export type TransferChunk = { logs: (TransferLog & { tsMs: number })[]; toBlock: number };

/**
 * Reads Base USDC Transfer logs matching any of `filters` over [from, head], in ranges of at most maxRange
 * blocks and at most maxRequests ranges per call. The range halves (down to MIN_RANGE) on a failed request,
 * which is rethrown, and doubles (up to maxRange) after GROW_AFTER consecutive successful ranges. `onChunk`
 * runs once per range, in block order, before the next request: committing the rows and the cursor there
 * keeps a failure from skipping or double counting. Returns the next unread block.
 */
export function createTransferScanner(client: LinkerClient, maxRange = 5000) {
  let range = maxRange;
  let successes = 0;
  return async function scan(o: {
    filters: TransferFilter[];
    from: number;
    head: number;
    maxRequests: number;
    onChunk: (c: TransferChunk) => void;
  }): Promise<number> {
    let from = o.from;
    for (let i = 0; i < o.maxRequests && from <= o.head; i++) {
      const to = Math.min(o.head, from + range - 1);
      const logs: TransferLog[] = [];
      try {
        for (const args of o.filters) {
          logs.push(...(await client.getLogs({ address: BASE_USDC, event: TRANSFER, args, fromBlock: BigInt(from), toBlock: BigInt(to) })));
        }
      } catch (err) {
        range = Math.max(MIN_RANGE, Math.floor(range / 2));
        successes = 0;
        throw err;
      }
      if (range < maxRange && ++successes >= GROW_AFTER) {
        range = Math.min(maxRange, range * 2);
        successes = 0;
      }
      const blockTs = new Map<bigint, number>();
      for (const l of logs) {
        if (l.blockNumber == null || blockTs.has(l.blockNumber)) continue;
        blockTs.set(l.blockNumber, Number((await client.getBlock({ blockNumber: l.blockNumber })).timestamp) * 1000);
      }
      o.onChunk({ logs: logs.flatMap((l) => (l.blockNumber == null ? [] : [{ ...l, tsMs: blockTs.get(l.blockNumber)! }])), toBlock: to });
      from = to + 1;
    }
    return from;
  };
}

export type LinkerDeps = {
  db: Db;
  publicClient: LinkerClient;
  address: `0x${string}`;
  intervalMs?: number;
  /** Largest eth_getLogs block span; halves on a failed request, grows back after successes. */
  maxRange?: number;
  /** Caps getLogs requests per run; the cursor lets the next run continue. */
  maxRequests?: number;
  now?: () => number;
};

type Sale = { id: number; ts: number; cost: bigint; payTo: string | null; paidFirst: boolean };
type Transfer = { tx_hash: string; log_index: number; ts: number; to_addr: string; amount: string };

const toAtomic = (decimal: string) => BigInt(decimal.replace(".", ""));

export function createUpstreamLinker(deps: LinkerDeps) {
  const { db, publicClient } = deps;
  const now = deps.now ?? Date.now;
  const maxRequests = deps.maxRequests ?? 20;
  const scan = createTransferScanner(publicClient, deps.maxRange ?? 5000);
  let failures = 0;
  let blockedUntil = 0;
  let running = false;

  const pendingSales = (): Sale[] => {
    const rows = db
      .prepare(
        `SELECT id, ts, upstream_cost AS cost, upstream_pay_to AS payTo, (kind IN ('upstream_cost', 'compute_cost', 'agent_inference_cost') OR model = 'aleph-credits') AS paidFirst FROM ledger_entries
         WHERE env = 'mainnet' AND kind IN ('sale', 'owner_sale', 'agent_inference_cost', 'compute_cost', 'upstream_cost') AND upstream_link = 'pending'
           AND CAST(upstream_cost AS REAL) > 0 AND upstream_tx IS NULL
         ORDER BY ts, id`,
      )
      .all() as { id: number; ts: string; cost: string; payTo: string | null; paidFirst: number }[];
    return rows.map((r) => ({ id: r.id, ts: Date.parse(r.ts), cost: toAtomic(r.cost), payTo: r.payTo?.toLowerCase() ?? null, paidFirst: r.paidFirst === 1 }));
  };

  const getCursor = () => (db.prepare(`SELECT block FROM upstream_link_cursor WHERE env = 'mainnet'`).get() as { block: number } | undefined)?.block;
  const setCursor = db.prepare(
    `INSERT INTO upstream_link_cursor (env, block) VALUES ('mainnet', ?) ON CONFLICT(env) DO UPDATE SET block = excluded.block`,
  );
  const insertTransfer = db.prepare(
    `INSERT OR IGNORE INTO base_transfers (tx_hash, log_index, block, ts, to_addr, amount) VALUES (?, ?, ?, ?, ?, ?)`,
  );

  /** Reads transfers up to the head; true when the head was reached. */
  async function sync(pending: Sale[]): Promise<boolean> {
    const head = Number(await publicClient.getBlockNumber());
    const blockMs = await measureBlockMs(publicClient, head);
    const cursor = getCursor();
    let from = cursor === undefined ? undefined : resumeBlock(cursor, head, blockMs);
    if (from === undefined) {
      if (pending.length === 0) {
        setCursor.run(head + 1);
        return true;
      }
      const behind = Math.ceil((now() - pending[0]!.ts + START_MARGIN_MS + PAID_FIRST_LEAD_MS) / blockMs);
      from = Math.max(0, head - behind);
    }
    const next = await scan({
      filters: [{ from: deps.address }],
      from,
      head,
      maxRequests,
      onChunk: ({ logs, toBlock }) =>
        db.transaction(() => {
          for (const l of logs) {
            if (l.transactionHash == null || l.logIndex == null || l.args.to == null || l.args.value == null) continue;
            insertTransfer.run(l.transactionHash.toLowerCase(), l.logIndex, Number(l.blockNumber), l.tsMs, l.args.to.toLowerCase(), l.args.value.toString());
          }
          setCursor.run(toBlock + 1);
        })(),
    });
    return next > head;
  }

  function match(pending: Sale[], caughtUp: boolean): number {
    const known = new Set(
      (db.prepare(`SELECT DISTINCT upstream_pay_to AS a FROM ledger_entries WHERE upstream_pay_to IS NOT NULL`).all() as { a: string }[]).map((r) => r.a.toLowerCase()),
    );
    const free = db
      .prepare(
        `SELECT tx_hash, log_index, ts, to_addr, amount FROM base_transfers t
         WHERE NOT EXISTS (SELECT 1 FROM ledger_entries WHERE lower(upstream_tx) = t.tx_hash)
         ORDER BY block, log_index`,
      )
      .all() as Transfer[];
    const used = new Set<string>();
    const link = db.prepare(
      `UPDATE ledger_entries SET upstream_tx = @tx, upstream_explorer_url = @url, upstream_link = 'linked', link_status = 'linked',
         tx_id = CASE WHEN kind IN ('agent_inference_cost', 'compute_cost', 'upstream_cost') THEN @tx ELSE tx_id END,
         explorer_url = CASE WHEN kind IN ('agent_inference_cost', 'compute_cost', 'upstream_cost') THEN @url ELSE explorer_url END
       WHERE id = @id`,
    );
    const unmatched = db.prepare(`UPDATE ledger_entries SET upstream_link = 'unmatched' WHERE id = ?`);
    let linked = 0;
    for (const s of pending) {
      const fits = free.filter(
        (t) =>
          !used.has(t.tx_hash) &&
          BigInt(t.amount) === s.cost &&
          t.ts >= s.ts - (s.paidFirst ? PAID_FIRST_LEAD_MS : 0) &&
          t.ts <= s.ts + MATCH_WINDOW_MS &&
          (s.payTo ? t.to_addr === s.payTo : true),
      );
      // Without a stored payTo, a recipient already seen on a linked sale beats an unknown one.
      const hit = (!s.payTo && fits.find((t) => known.has(t.to_addr))) || fits[0];
      if (hit) {
        used.add(hit.tx_hash);
        link.run({ tx: hit.tx_hash, url: basescanTx(hit.tx_hash), id: s.id });
        linked++;
      } else if (caughtUp && now() - s.ts > UNMATCHED_AFTER_MS) {
        unmatched.run(s.id);
      }
    }
    db.prepare(`DELETE FROM base_transfers WHERE ts < ?`).run(now() - KEEP_TRANSFERS_MS);
    return linked;
  }

  /** One pass; never throws. Returns the number of sales linked. */
  async function run(): Promise<number> {
    if (running || now() < blockedUntil) return 0;
    running = true;
    try {
      const pending = pendingSales();
      const old = pending.filter((s) => now() - s.ts > MIN_AGE_MS);
      if (old.length === 0 && getCursor() !== undefined) return 0;
      let caughtUp: boolean;
      try {
        caughtUp = await sync(pending);
        failures = 0;
      } catch (err) {
        failures++;
        blockedUntil = now() + Math.min(MAX_BACKOFF_MS, 60_000 * 2 ** (failures - 1));
        log.error(`[upstream-link] log scan failed: ${err instanceof Error ? err.message.split("\n")[0] : "unknown error"}`);
        return 0;
      }
      const n = match(old, caughtUp);
      if (n > 0) log.info(`[upstream-link] linked ${n} sale(s) to Base transfers`);
      return n;
    } finally {
      running = false;
    }
  }

  return { run };
}

/** Runs now and every 2 minutes; the returned function stops it. */
export function startUpstreamLinker(deps: LinkerDeps): () => void {
  const linker = createUpstreamLinker(deps);
  void linker.run();
  const timer = setInterval(() => void linker.run(), deps.intervalMs ?? 120_000);
  timer.unref();
  return () => clearInterval(timer);
}
