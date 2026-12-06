import { createBaseCapitalDetector } from "../base/capital-detect.js";
import type { LinkerClient } from "../base/upstream-linker.js";
import type { Config, Env } from "../config.js";
import { isOwner } from "../db/capital.js";
import type { Db } from "../db/index.js";
import { formatUsdc, insertEntry } from "../db/ledger.js";
import { hashscanTx } from "../explorer.js";
import { log } from "../log.js";

/**
 * Owner capital on Hedera, from the mirror node. A successful transaction paid by an owner address
 * that credits the agent account is capital_in; one paid by the agent that credits an owner address is
 * capital_out. x402 customer payments are paid by the facilitator and never match. Rows go through the
 * normal ledger path, so the publisher copies them to HCS.
 */
const SETTLE_MS = 2 * 60_000;
export const USDC_TOKEN: Record<Env, string> = { testnet: "0.0.429274", mainnet: "0.0.456858" };
const MIRROR: Record<Env, string> = {
  testnet: "https://testnet.mirrornode.hedera.com",
  mainnet: "https://mainnet.mirrornode.hedera.com",
};

export type CapitalDetectDeps = {
  db: Db;
  cfg: Pick<Config, "hedera" | "ownerAddresses" | "enabledNetworks" | "tee">;
  mirrorBase?: Partial<Record<Env, string>>;
  fetchImpl?: typeof fetch;
  intervalMs?: number;
  /** Caps pages per scan; the cursor lets the next scan continue. */
  maxPages?: number;
  now?: () => number;
  /** The agent's Base wallet; set only when mainnet is enabled. */
  base?: { publicClient: LinkerClient; address: `0x${string}` };
};

type MirrorTx = {
  transaction_id?: string;
  consensus_timestamp?: string;
  result?: string;
  nonce?: number;
  transfers?: { account: string; amount: number }[];
  token_transfers?: { token_id: string; account: string; amount: number }[];
};

// Mirror ids look like 0.0.5-1700000000-123456789; the ledger stores SDK ids (0.0.5@1700000000.123456789).
export function sdkTxId(mirrorId: string): string {
  const m = mirrorId.match(/^(\d+\.\d+\.\d+)-(\d+)-(\d+)$/);
  return m ? `${m[1]}@${m[2]}.${m[3]}` : mirrorId;
}

// Mirror consensus timestamps are "seconds.nanos"; the ISO form keeps millisecond precision.
export function consensusIso(ts: string): string {
  const [sec, nanos = "0"] = ts.split(".");
  return new Date(Number(sec) * 1000 + Number(nanos.padEnd(9, "0").slice(0, 3))).toISOString();
}

function formatHbar(tinybars: bigint): string {
  const neg = tinybars < 0n;
  const abs = neg ? -tinybars : tinybars;
  return `${neg ? "-" : ""}${abs / 100_000_000n}.${(abs % 100_000_000n).toString().padStart(8, "0")}`;
}

export async function detectOwnerCapital(deps: CapitalDetectDeps, env: Env, account: string): Promise<number> {
  const { db, cfg } = deps;
  const base = (deps.mirrorBase?.[env] ?? MIRROR[env]).replace(/\/+$/, "");
  const doFetch = deps.fetchImpl ?? fetch;
  const maxPages = deps.maxPages ?? 200;
  const now = deps.now ?? Date.now;
  const usdc = USDC_TOKEN[env];
  const agentPrefix = `${account}-`;

  const getJson = async (url: string): Promise<any> => {
    const res = await doFetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`mirror node returned ${res.status} for ${url}`);
    return res.json();
  };

  const cursor = (db.prepare(`SELECT ts FROM capital_cursor WHERE env = ?`).get(env) as { ts: string } | undefined)?.ts;
  const setCursor = db.prepare(
    `INSERT INTO capital_cursor (env, ts) VALUES (?, ?) ON CONFLICT(env) DO UPDATE SET ts = excluded.ts`,
  );
  const inLedger = db.prepare(
    `SELECT 1 FROM ledger_entries WHERE env = ? AND kind NOT IN ('capital_in', 'capital_out') AND (tx_id = ? OR refund_tx = ? OR upstream_tx = ?)`,
  );
  const capitalExists = db.prepare(
    `SELECT 1 FROM ledger_entries WHERE env = ? AND tx_id = ? AND asset = ? AND kind IN ('capital_in', 'capital_out')`,
  );

  let usdPerHbar: number | undefined;
  const hbarRate = async () => {
    if (usdPerHbar === undefined) {
      const rate = (await getJson(`${base}/api/v1/network/exchangerate`))?.current_rate;
      const cents = Number(rate?.cent_equivalent);
      const hbars = Number(rate?.hbar_equivalent);
      if (!(cents > 0) || !(hbars > 0)) throw new Error("mirror node exchange rate is missing");
      usdPerHbar = cents / hbars / 100;
    }
    return usdPerHbar;
  };

  type Found = { asset: string; atomic: bigint };
  const classify = (tx: MirrorTx): { kind: "capital_in" | "capital_out"; counterparty: string; found: Found[] } | undefined => {
    if (tx.result !== "SUCCESS" || !tx.transaction_id || (tx.nonce ?? 0) !== 0) return undefined;
    const payerMatch = tx.transaction_id.match(/^(\d+\.\d+\.\d+)-/);
    if (!payerMatch) return undefined;
    const payer = payerMatch[1]!;
    const transfers = tx.transfers ?? [];
    const tokens = (tx.token_transfers ?? []).filter((t) => t.token_id === usdc);
    const sumFor = (rows: { account: string; amount: number }[], pred: (a: string) => boolean) =>
      rows.filter((r) => pred(r.account)).reduce((n, r) => n + BigInt(r.amount), 0n);
    if (isOwner(cfg.ownerAddresses, payer)) {
      const hbar = sumFor(transfers, (a) => a === account);
      const tok = sumFor(tokens, (a) => a === account);
      const found: Found[] = [];
      if (hbar > 0n) found.push({ asset: "HBAR", atomic: hbar });
      if (tok > 0n) found.push({ asset: "USDC", atomic: tok });
      return found.length ? { kind: "capital_in", counterparty: payer, found } : undefined;
    }
    if (tx.transaction_id.startsWith(agentPrefix)) {
      const isOwnerAcct = (a: string) => a !== account && isOwner(cfg.ownerAddresses, a);
      const credits = (rows: { account: string; amount: number }[]) => rows.filter((r) => r.amount > 0 && isOwnerAcct(r.account));
      const hbar = sumFor(credits(transfers), () => true);
      const tok = sumFor(credits(tokens), () => true);
      const found: Found[] = [];
      if (hbar > 0n) found.push({ asset: "HBAR", atomic: hbar });
      if (tok > 0n) found.push({ asset: "USDC", atomic: tok });
      const to = [...credits(transfers), ...credits(tokens)][0]?.account;
      return found.length && to ? { kind: "capital_out", counterparty: to, found } : undefined;
    }
    return undefined;
  };

  let recorded = 0;
  const since = cursor ? `&timestamp=gt:${cursor}` : "";
  let url: string | undefined = `${base}/api/v1/transactions?account.id=${account}&limit=100&order=asc${since}`;
  for (let page = 0; url && page < maxPages; page++) {
    const body = await getJson(url);
    // Transactions younger than the settle window may still be gateway refunds or sales awaiting their ledger row;
    // the scan stops before the first one and the cursor stays behind it.
    const all = (body?.transactions ?? []) as MirrorTx[];
    const cutoff = (now() - SETTLE_MS) / 1000;
    const young = all.findIndex((t) => Number(t.consensus_timestamp) > cutoff);
    const txs = young < 0 ? all : all.slice(0, young);
    const hits = txs.map((tx) => ({ tx, c: classify(tx) })).filter((h) => h.c);
    if (hits.some((h) => h.c!.found.some((f) => f.asset === "HBAR"))) await hbarRate();
    // A page commits rows and cursor together, so a failure never skips or double counts.
    const lastTs = [...txs].reverse().find((t) => t.consensus_timestamp)?.consensus_timestamp;
    db.transaction(() => {
      for (const { tx, c } of hits) {
        const txId = sdkTxId(tx.transaction_id!);
        for (const f of c!.found) {
          if (capitalExists.get(env, txId, f.asset)) continue;
          if (inLedger.get(env, txId, txId, txId)) continue;
          const sign = c!.kind === "capital_in" ? 1n : -1n;
          const hbar = f.asset === "HBAR";
          const amount = hbar ? formatHbar(sign * f.atomic) : formatUsdc(sign * f.atomic);
          const usd = hbar ? Math.round(Number(amount) * usdPerHbar! * 1e6) / 1e6 : Number(amount);
          insertEntry(db, {
            ts: tx.consensus_timestamp ? consensusIso(tx.consensus_timestamp) : undefined,
            tsOnChain: tx.consensus_timestamp ? true : undefined,
            env,
            kind: c!.kind,
            chain: "hedera",
            asset: f.asset,
            amount,
            usdValue: usd,
            counterparty: c!.counterparty,
            txId,
            explorerUrl: hashscanTx(env, txId),
            note: hbar ? "owner capital (auto-detected); usd at mirror rate when detected" : "owner capital (auto-detected)",
          });
          recorded++;
        }
      }
      if (lastTs) setCursor.run(env, lastTs);
    })();
    if (young >= 0) break;
    const next = body?.links?.next;
    url = typeof next === "string" && next ? (next.startsWith("http") ? next : `${base}${next}`) : undefined;
  }
  return recorded;
}

/** Scans every configured network, and Base when the wallet is set, now and every 5 minutes; failures are logged, never thrown. */
export function startCapitalDetector(deps: CapitalDetectDeps): () => void {
  if (deps.cfg.ownerAddresses.length === 0) return () => {};
  const base =
    deps.base && deps.cfg.enabledNetworks.includes("mainnet")
      ? createBaseCapitalDetector({
          db: deps.db,
          ...deps.base,
          ownerAddresses: deps.cfg.ownerAddresses,
          walletCreatedAtMs: deps.cfg.tee?.walletCreatedAtMs,
        })
      : undefined;
  let running = false;
  const scan = async () => {
    if (running) return;
    running = true;
    try {
      for (const env of deps.cfg.enabledNetworks) {
        const account = deps.cfg.hedera[env]?.account;
        if (!account) continue;
        try {
          const n = await detectOwnerCapital(deps, env, account);
          if (n > 0) log.info(`[capital] ${env}: recorded ${n} owner capital row(s)`);
        } catch (err) {
          log.error(`[capital] ${env} scan failed: ${err instanceof Error ? err.message : "unknown error"}`);
        }
      }
      if (base) {
        try {
          const n = await base.run();
          if (n > 0) log.info(`[capital] base: recorded ${n} owner capital row(s)`);
        } catch (err) {
          log.error(`[capital] base scan failed: ${err instanceof Error ? err.message.split("\n")[0] : "unknown error"}`);
        }
      }
    } finally {
      running = false;
    }
  };
  void scan();
  const timer = setInterval(() => void scan(), deps.intervalMs ?? 5 * 60_000);
  timer.unref();
  return () => clearInterval(timer);
}
