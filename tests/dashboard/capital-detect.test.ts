import { describe, expect, it, vi } from "vitest";
import { detectOwnerCapital } from "../../src/dashboard/capital-detect.js";
import { openDb } from "../../src/db/index.js";
import { recordCapitalEntries } from "../../src/db/capital-entries.js";
import { summary } from "../../src/db/ledger.js";

const AGENT = "0.0.10976418";
const OWNER = "0.0.10975742";
const FACILITATOR = "0.0.7777";
const USDC = "0.0.456858";
const BASE = "https://mirror.test";
const RATE = { current_rate: { cent_equivalent: 10, hbar_equivalent: 1 } };

type Page = { transactions: unknown[]; links: { next: string | null } };

function mirror(pages: Record<string, Page>) {
  const seen: string[] = [];
  const fetchImpl = vi.fn(async (input: string | URL | Request) => {
    const u = new URL(String(input));
    const key = u.pathname + u.search;
    seen.push(key);
    if (u.pathname === "/api/v1/network/exchangerate") return Response.json(RATE);
    const hit = Object.entries(pages).find(([k]) => key.startsWith(k) && (k.includes("gt:") ? key === k : !key.includes("gt:") || key === k));
    return hit ? Response.json(hit[1]) : new Response("none", { status: 404 });
  });
  return { fetchImpl: fetchImpl as unknown as typeof fetch, seen };
}

const T = (payer: string, ts: string, extra: Record<string, unknown>) => ({
  transaction_id: `${payer}-${ts.replace(".", "-")}`,
  consensus_timestamp: ts,
  result: "SUCCESS",
  nonce: 0,
  ...extra,
});
const hbarIn = (payer: string, ts: string, tinybars: number) =>
  T(payer, ts, { transfers: [{ account: payer, amount: -tinybars - 5 }, { account: AGENT, amount: tinybars }, { account: "0.0.98", amount: 5 }] });
const usdcIn = (payer: string, ts: string, atomic: number) =>
  T(payer, ts, { token_transfers: [{ token_id: USDC, account: payer, amount: -atomic }, { token_id: USDC, account: AGENT, amount: atomic }] });

const first = `/api/v1/transactions?account.id=${AGENT}&limit=100&order=asc`;
const deps = (db: ReturnType<typeof openDb>, fetchImpl: typeof fetch, owners = [OWNER]) => ({
  db,
  fetchImpl,
  mirrorBase: { mainnet: BASE },
  cfg: { hedera: { mainnet: { account: AGENT } }, ownerAddresses: owners, enabledNetworks: ["mainnet" as const] },
});

describe("owner capital detection", () => {
  it("records owner HBAR and USDC, ignores facilitator, non-owner and prefix-collision payers", async () => {
    const db = openDb(":memory:");
    const { fetchImpl } = mirror({
      [first]: {
        transactions: [
          hbarIn(OWNER, "100.000000001", 2_000_000_000),
          usdcIn(OWNER, "101.000000001", 5_000_000),
          // x402 payment whose payer is the facilitator, owner only appears as sender of the token.
          T(FACILITATOR, "102.000000001", { token_transfers: [{ token_id: USDC, account: OWNER, amount: -2000 }, { token_id: USDC, account: AGENT, amount: 2000 }] }),
          hbarIn("0.0.555", "103.000000001", 1_000_000),
          hbarIn(OWNER + "0", "104.000000001", 1_000_000),
          { ...hbarIn(OWNER, "105.000000001", 1_000_000), result: "INSUFFICIENT_PAYER_BALANCE" },
        ],
        links: { next: null },
      },
    });
    const n = await detectOwnerCapital(deps(db, fetchImpl), "mainnet", AGENT);
    expect(n).toBe(2);
    const rows = db.prepare(`SELECT kind, asset, amount, usd_value, tx_id, explorer_url FROM ledger_entries ORDER BY id`).all() as any[];
    expect(rows).toEqual([
      { kind: "capital_in", asset: "HBAR", amount: "20.00000000", usd_value: 2, tx_id: `${OWNER}@100.000000001`, explorer_url: `https://hashscan.io/mainnet/transaction/${OWNER}-100-000000001` },
      { kind: "capital_in", asset: "USDC", amount: "5.000000", usd_value: 5, tx_id: `${OWNER}@101.000000001`, explorer_url: `https://hashscan.io/mainnet/transaction/${OWNER}-101-000000001` },
    ]);
    expect(summary(db, "mainnet").capitalInUsd).toBe(7);
  });

  it("follows pagination, persists the cursor and is idempotent", async () => {
    const db = openDb(":memory:");
    const next = `${first}&timestamp=gt:100.000000001`;
    const m1 = mirror({
      [first]: { transactions: [hbarIn(OWNER, "100.000000001", 100_000_000)], links: { next } },
      [next]: { transactions: [usdcIn(OWNER, "101.000000001", 1_000_000)], links: { next: null } },
    });
    expect(await detectOwnerCapital(deps(db, m1.fetchImpl), "mainnet", AGENT)).toBe(2);
    expect(m1.seen).toContain(next);
    expect((db.prepare(`SELECT ts FROM capital_cursor WHERE env = 'mainnet'`).get() as any).ts).toBe("101.000000001");

    // Restart: the scan resumes after the cursor; the replayed page records nothing new.
    const resume = `${first}&timestamp=gt:101.000000001`;
    const m2 = mirror({
      [resume]: { transactions: [usdcIn(OWNER, "101.000000001", 1_000_000), hbarIn(OWNER, "100.000000001", 100_000_000)], links: { next: null } },
    });
    expect(await detectOwnerCapital(deps(db, m2.fetchImpl), "mainnet", AGENT)).toBe(0);
    expect(m2.seen[0]).toBe(resume);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM ledger_entries`).get()).toEqual({ n: 2 });
  });

  it("records agent transfers to an owner as capital_out, skipping tx already in the ledger", async () => {
    const db = openDb(":memory:");
    db.prepare(`INSERT INTO ledger_entries (ts, env, kind, chain, asset, amount, usd_value, tx_id) VALUES ('t','mainnet','refund','hedera','USDC','-0.001',-0.001,?)`).run(`${AGENT}@201.000000001`);
    const out = (ts: string, atomic: number) =>
      T(AGENT, ts, { token_transfers: [{ token_id: USDC, account: AGENT, amount: -atomic }, { token_id: USDC, account: OWNER, amount: atomic }] });
    const { fetchImpl } = mirror({
      [first]: { transactions: [out("200.000000001", 3_000_000), out("201.000000001", 1000)], links: { next: null } },
    });
    expect(await detectOwnerCapital(deps(db, fetchImpl), "mainnet", AGENT)).toBe(1);
    const row = db.prepare(`SELECT kind, amount, usd_value, counterparty FROM ledger_entries WHERE kind = 'capital_out'`).get();
    expect(row).toEqual({ kind: "capital_out", amount: "-3.000000", usd_value: -3, counterparty: OWNER });
    expect(summary(db, "mainnet").capitalOutUsd).toBe(3);
  });

  it("leaves the cursor untouched when the mirror fails", async () => {
    const db = openDb(":memory:");
    const fetchImpl = vi.fn(async () => new Response("boom", { status: 500 })) as unknown as typeof fetch;
    await expect(detectOwnerCapital(deps(db, fetchImpl), "mainnet", AGENT)).rejects.toThrow();
    expect(db.prepare(`SELECT COUNT(*) AS n FROM capital_cursor`).get()).toEqual({ n: 0 });
  });
});

describe("owner capital guards", () => {
  it("skips owner-paid txs already in the ledger as sales or refunds", async () => {
    const db = openDb(":memory:");
    db.prepare(`INSERT INTO ledger_entries (ts, env, kind, chain, asset, amount, usd_value, tx_id) VALUES ('t','mainnet','owner_sale','hedera','USDC','0.002',0.002,?)`).run(`${OWNER}@100.000000001`);
    const { fetchImpl } = mirror({ [first]: { transactions: [usdcIn(OWNER, "100.000000001", 2000), usdcIn(OWNER, "101.000000001", 3000)], links: { next: null } } });
    expect(await detectOwnerCapital(deps(db, fetchImpl), "mainnet", AGENT)).toBe(1);
  });

  it("records both assets of one tx", async () => {
    const db = openDb(":memory:");
    const both = T(OWNER, "100.000000001", {
      transfers: [{ account: OWNER, amount: -100 }, { account: AGENT, amount: 100 }],
      token_transfers: [{ token_id: USDC, account: AGENT, amount: 1000 }],
    });
    const { fetchImpl } = mirror({ [first]: { transactions: [both], links: { next: null } } });
    expect(await detectOwnerCapital(deps(db, fetchImpl), "mainnet", AGENT)).toBe(2);
  });

  it("holds back transactions younger than 2 minutes and does not advance the cursor past them", async () => {
    const db = openDb(":memory:");
    const nowMs = 1_000_000_000_000;
    const old = `${nowMs / 1000 - 600}.000000001`;
    const fresh = `${nowMs / 1000 - 10}.000000001`;
    const out = (ts: string) => T(AGENT, ts, { token_transfers: [{ token_id: USDC, account: AGENT, amount: -1000 }, { token_id: USDC, account: OWNER, amount: 1000 }] });
    const { fetchImpl } = mirror({ [first]: { transactions: [out(old), out(fresh)], links: { next: null } } });
    expect(await detectOwnerCapital({ ...deps(db, fetchImpl), now: () => nowMs }, "mainnet", AGENT)).toBe(1);
    expect((db.prepare(`SELECT ts FROM capital_cursor`).get() as any).ts).toBe(old);
  });
});

describe("alias-created account", () => {
  // HBAR sent to an EVM alias creates the account: the mirror lists the owner's CRYPTOTRANSFER (nonce 0)
  // and a CRYPTOCREATEACCOUNT child (nonce 1, same transaction id, consensus 1 ns earlier).
  const PAYER = "0.0.10975873";
  const NEW = "0.0.10978073";
  const txSec = 1_764_900_000;
  const txId = `${PAYER}-${txSec - 5}-123456789`;
  const parent = {
    name: "CRYPTOTRANSFER",
    transaction_id: txId,
    consensus_timestamp: `${txSec}.000000002`,
    result: "SUCCESS",
    nonce: 0,
    charged_tx_fee: 228223,
    transfers: [
      { account: "0.0.3", amount: 9_000, is_approval: false },
      { account: "0.0.98", amount: 219_223, is_approval: false },
      { account: PAYER, amount: -300_228_223, is_approval: false },
      { account: NEW, amount: 300_000_000, is_approval: false },
    ],
    token_transfers: [],
  };
  const child = {
    name: "CRYPTOCREATEACCOUNT",
    transaction_id: txId,
    consensus_timestamp: `${txSec}.000000001`,
    result: "SUCCESS",
    nonce: 1,
    charged_tx_fee: 0,
    transfers: [],
    token_transfers: [],
  };
  const url = `/api/v1/transactions?account.id=${NEW}&limit=100&order=asc`;
  const aliasDeps = (db: ReturnType<typeof openDb>, nowMs: number) => ({
    db,
    fetchImpl: mirror({ [url]: { transactions: [child, parent], links: { next: null } } }).fetchImpl,
    mirrorBase: { mainnet: BASE },
    cfg: { hedera: { mainnet: { account: NEW } }, ownerAddresses: [PAYER], enabledNetworks: ["mainnet" as const] },
    now: () => nowMs,
  });

  it("records the owner funding once as capital_in, only after the settle window", async () => {
    const db = openDb(":memory:");
    expect(await detectOwnerCapital(aliasDeps(db, txSec * 1000 + 60_000), "mainnet", NEW)).toBe(0);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM ledger_entries`).get()).toEqual({ n: 0 });

    expect(await detectOwnerCapital(aliasDeps(db, txSec * 1000 + 5 * 60_000), "mainnet", NEW)).toBe(1);
    const rows = db.prepare(`SELECT kind, chain, asset, amount, counterparty, tx_id FROM ledger_entries`).all();
    expect(rows).toEqual([
      { kind: "capital_in", chain: "hedera", asset: "HBAR", amount: "3.00000000", counterparty: PAYER, tx_id: `${PAYER}@${txSec - 5}.123456789` },
    ]);
  });
});

describe("CAPITAL_ENTRIES", () => {
  const entry = { env: "mainnet", chain: "base", asset: "USDC", amount: "10", tx: "0xabc", direction: "in", note: "Bybit funding" };

  it("inserts valid entries once", () => {
    const db = openDb(":memory:");
    const raw = JSON.stringify([entry, { ...entry, asset: "ETH", tx: "0xdef", amount: "0.5", usd: 1500 }, { ...entry, asset: "ETH", tx: "0xfed" }]);
    expect(recordCapitalEntries(db, raw)).toBe(3);
    expect(recordCapitalEntries(db, raw)).toBe(0);
    const rows = db.prepare(`SELECT asset, usd_value, note, explorer_url FROM ledger_entries ORDER BY id`).all() as any[];
    expect(rows[0]).toEqual({ asset: "USDC", usd_value: 10, note: "Bybit funding", explorer_url: "https://basescan.org/tx/0xabc" });
    expect(rows[1].usd_value).toBe(1500);
    expect(rows[2]).toMatchObject({ usd_value: 0, note: "Bybit funding; usd not set" });
    expect(summary(db, "mainnet").capitalInUsd).toBe(1510);
  });

  it("normalises hedera tx ids and asset case", () => {
    const db = openDb(":memory:");
    const h = { ...entry, chain: "hedera", asset: "usdc" };
    expect(recordCapitalEntries(db, JSON.stringify([{ ...h, tx: "0.0.5-1700000000-123456789" }]))).toBe(1);
    expect(recordCapitalEntries(db, JSON.stringify([{ ...h, asset: "USDC", tx: "0.0.5@1700000000.123456789" }]))).toBe(0);
    expect(db.prepare(`SELECT asset, tx_id FROM ledger_entries`).get()).toEqual({ asset: "USDC", tx_id: "0.0.5@1700000000.123456789" });
  });

  it("records out entries as negative", () => {
    const db = openDb(":memory:");
    recordCapitalEntries(db, JSON.stringify([{ ...entry, direction: "out" }]));
    expect(db.prepare(`SELECT kind, amount, usd_value FROM ledger_entries`).get()).toEqual({ kind: "capital_out", amount: "-10", usd_value: -10 });
  });

  it("skips invalid entries and bad JSON without throwing", () => {
    const db = openDb(":memory:");
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const bad = [
      { ...entry, chain: "solana" },
      { ...entry, amount: "-1" },
      { ...entry, amount: "0" },
      { ...entry, asset: "" },
      { ...entry, direction: "sideways" },
      "nope",
    ];
    expect(recordCapitalEntries(db, JSON.stringify([...bad, entry]))).toBe(1);
    expect(recordCapitalEntries(db, "{not json")).toBe(0);
    expect(recordCapitalEntries(db, '{"a":1}')).toBe(0);
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });
});
