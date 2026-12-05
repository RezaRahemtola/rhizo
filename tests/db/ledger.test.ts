import { beforeEach, describe, expect, it } from "vitest";
import { openDb, type Db } from "../../src/db/index.js";
import { insertDecision, updateDecisionOutcome } from "../../src/db/decisions.js";
import { formatUsdc, insertEntry, listEntries, setHcsSeq, summary, unpublished, type LedgerEntryInput } from "../../src/db/ledger.js";
import { beginSale, recordFlatSale } from "../../src/db/sales.js";
import { getRequest, insertRequest, updateRequest } from "../../src/db/requests.js";
import { AAVE_POOL } from "../../src/base/aave.js";
import { basescanTx, hashscanTx, hyperliquidTx } from "../../src/explorer.js";

const base: LedgerEntryInput = {
  env: "testnet",
  kind: "revenue",
  chain: "hedera",
  asset: "USDC",
  amount: "0.002000",
  usdValue: 0.002,
};

let db: Db;
beforeEach(() => {
  db = openDb(":memory:");
});

describe("summary", () => {
  it("adds yield to net, ignores transfers", () => {
    insertEntry(db, { env: "mainnet", kind: "transfer", chain: "base", asset: "USDC", amount: "-10.000000", usdValue: -10, counterparty: AAVE_POOL });
    insertEntry(db, { env: "mainnet", kind: "yield", chain: "base", asset: "USDC", amount: "0.020000", usdValue: 0.02, counterparty: AAVE_POOL });
    const s = summary(db, "mainnet");
    expect(s.yieldUsd).toBe(0.02);
    expect(s.netUsd).toBe(0.02);
    expect(s.costsUsd).toBe(0);
    expect(s.paidRequests).toBe(0);
  });

  it("computes revenue net of refunds, payers, requests; excludes transfers", () => {
    insertEntry(db, { ...base, counterparty: "0.0.1", txId: "0.0.9@1.1" });
    insertEntry(db, { ...base, counterparty: "0.0.1", txId: "0.0.9@1.2" });
    insertEntry(db, { ...base, counterparty: "0.0.2", txId: "0.0.9@1.3" });
    insertEntry(db, { ...base, kind: "refund", amount: "-0.001000", usdValue: -0.001, counterparty: "0.0.2" });
    insertEntry(db, { ...base, kind: "transfer", amount: "10.000000", usdValue: 10, txId: "0.0.9@1.4" });
    const s = summary(db, "testnet");
    expect(s.revenueUsd).toBe(0.005);
    expect(s.uniquePayers).toBe(2);
    expect(s.paidRequests).toBe(3);
    expect(s.costsUsd).toBe(0);
    expect(s.tradingPnlUsd).toBe(0);
  });

  it("keeps capital out of revenue, costs, pnl, net and counts", () => {
    insertEntry(db, { ...base, counterparty: "0.0.1", txId: "0.0.9@1.1" });
    insertEntry(db, { ...base, kind: "capital_in", amount: "25.000000", usdValue: 25, counterparty: "0.0.7" });
    insertEntry(db, { ...base, kind: "capital_in", chain: "base", amount: "10", usdValue: 10 });
    insertEntry(db, { ...base, kind: "capital_out", amount: "-5", usdValue: -5 });
    const s = summary(db, "testnet");
    expect(s.capitalInUsd).toBe(35);
    expect(s.capitalOutUsd).toBe(5);
    expect(s.revenueUsd).toBe(0.002);
    expect(s.costsUsd).toBe(0);
    expect(s.tradingPnlUsd).toBe(0);
    expect(s.netUsd).toBe(0.002);
    expect(s.uniquePayers).toBe(1);
    expect(s.paidRequests).toBe(1);
  });

  it("reports owner revenue separately from external revenue", () => {
    insertEntry(db, { ...base, counterparty: "0.0.1", txId: "0.0.9@1.1" });
    insertEntry(db, { ...base, kind: "owner_revenue", counterparty: "0.0.7" });
    insertEntry(db, { ...base, kind: "owner_revenue", counterparty: "0.0.7" });
    const s = summary(db, "testnet");
    expect(s.ownerRevenueUsd).toBe(0.004);
    expect(s.ownerRequests).toBe(2);
    expect(s.ownerPayers).toBe(1);
    expect(s.revenueUsd).toBe(0.002);
    expect(s.netUsd).toBe(0.002);
    expect(s.uniquePayers).toBe(1);
    expect(s.paidRequests).toBe(1);
    expect(s.capitalInUsd).toBe(0);
  });

  it("sums trading pnl and costs, net combines them", () => {
    insertEntry(db, { ...base, kind: "trade_open", chain: "hyperliquid", amount: "-2", usdValue: -2 });
    insertEntry(db, { ...base, kind: "trade_settlement", chain: "hyperliquid", amount: "3", usdValue: 3 });
    insertEntry(db, { ...base, kind: "upstream_cost", chain: "base", amount: "-0.0005", usdValue: -0.0005 });
    insertEntry(db, { ...base, kind: "swap", chain: "hedera", amount: "-0.01", usdValue: -0.01 });
    insertEntry(db, { ...base });
    const s = summary(db, "testnet");
    expect(s.tradingPnlUsd).toBe(1);
    expect(s.costsUsd).toBe(0.0105);
    expect(s.netUsd).toBe(0.9915);
  });

  it("counts hedera tx rows and published rows", () => {
    const a = insertEntry(db, { ...base, txId: "0.0.9@1.1" });
    insertEntry(db, { ...base, chain: "base", txId: "0xabc" });
    insertEntry(db, { ...base, kind: "hedera_fee" });
    expect(summary(db, "testnet").hederaTxCount).toBe(1);
    setHcsSeq(db, "ledger_entries", a, "0.0.77", 5);
    const d = insertDecision(db, { cycleId: "c1", env: "testnet", action: "hold" });
    setHcsSeq(db, "decisions", d, "0.0.78", 1);
    expect(summary(db, "testnet").hederaTxCount).toBe(3);
  });

  it("isolates envs", () => {
    insertEntry(db, { ...base, env: "mainnet", counterparty: "0.0.5" });
    expect(summary(db, "testnet").paidRequests).toBe(0);
    expect(summary(db, "mainnet").paidRequests).toBe(1);
  });
});

describe("summary computeCredits", () => {
  const credit = (payer: string, tx: string, owner: boolean, paid: bigint, cost: bigint) =>
    recordFlatSale(
      db,
      { env: "mainnet", payer, paidAtomic: paid, customerTx: tx, requestId: tx, model: "aleph-credits", provider: "libertai-credits", owner },
      { costAtomic: cost },
    );

  it("sums credit sales, excluding owner sales, other models and pending sales", () => {
    credit("0.0.1", "0.0.9@1.1", false, 10_000_000n, 8_000_000n);
    credit("0.0.2", "0.0.9@1.2", false, 5_000_000n, 4_000_000n);
    credit("0.0.7", "0.0.9@1.3", true, 3_000_000n, 2_000_000n);
    recordFlatSale(db, { env: "mainnet", payer: "0.0.3", paidAtomic: 1_000_000n, customerTx: "0.0.9@1.4", requestId: "r", model: "m", provider: "blockrun", owner: false });
    beginSale(db, { env: "mainnet", payer: "0.0.4", paidAtomic: 9_000_000n, customerTx: "0.0.9@1.5", requestId: "p", model: "aleph-credits", provider: "libertai-credits", owner: false });
    const s = summary(db, "mainnet");
    expect(s.computeCredits).toEqual({ count: 2, volumeUsd: 15, revenueUsd: 15, costUsd: 12, marginUsd: 3 });
    expect(s.ownerRevenueUsd).toBe(3);
  });

  it("is zero without credit sales", () => {
    expect(summary(db, "mainnet").computeCredits).toEqual({ count: 0, volumeUsd: 0, revenueUsd: 0, costUsd: 0, marginUsd: 0 });
  });
});

describe("ledger rows", () => {
  it("lists newest first with paging and defaults", () => {
    for (let i = 0; i < 3; i++) insertEntry(db, { ...base, note: `n${i}` });
    const rows = listEntries(db, "testnet", 2, 0);
    expect(rows.map((r) => r.note)).toEqual(["n2", "n1"]);
    expect(rows[0]!.linkStatus).toBe("linked");
    expect(listEntries(db, "testnet", 2, 2).map((r) => r.note)).toEqual(["n0"]);
  });

  it("unpublished skips rows with an hcs seq", () => {
    const a = insertEntry(db, base);
    const b = insertEntry(db, base);
    setHcsSeq(db, "ledger_entries", a, "0.0.77", 1);
    expect(unpublished(db, "ledger_entries", 10).map((r) => r.id)).toEqual([b]);
  });
});

describe("requests and decisions", () => {
  it("inserts then updates a request", () => {
    insertRequest(db, { id: "r1", env: "testnet", model: "m", price: "0.002000" });
    expect(getRequest(db, "r1")?.status).toBe("pending");
    updateRequest(db, "r1", { status: "ok", promptTokens: 3, completionTokens: 4, payer: "0.0.1", settleTx: "0.0.9@1.1" });
    expect(getRequest(db, "r1")).toMatchObject({
      status: "ok",
      prompt_tokens: 3,
      completion_tokens: 4,
      payer: "0.0.1",
      settle_tx: "0.0.9@1.1",
      model: "m",
    });
  });

  it("updates a decision outcome", () => {
    const id = insertDecision(db, { cycleId: "c", env: "testnet", action: "open_long" });
    updateDecisionOutcome(db, id, "executed", "pass");
    const row = db.prepare("SELECT outcome, guard_result FROM decisions WHERE id = ?").get(id);
    expect(row).toEqual({ outcome: "executed", guard_result: "pass" });
  });
});

describe("explorer links", () => {
  it("builds explorer urls", () => {
    expect(hashscanTx("testnet", "0.0.9185802@1796318495.348943173")).toBe(
      "https://hashscan.io/testnet/transaction/0.0.9185802-1796318495-348943173",
    );
    expect(hashscanTx("mainnet", "0.0.1@2.3")).toBe("https://hashscan.io/mainnet/transaction/0.0.1-2-3");
    expect(basescanTx("0xabc")).toBe("https://basescan.org/tx/0xabc");
    expect(hyperliquidTx("0xdef")).toContain("0xdef");
  });
});

describe("formatUsdc", () => {
  it("formats atomic amounts with 6 decimals", () => {
    expect(formatUsdc(2000n)).toBe("0.002000");
    expect(formatUsdc(12_345_678n)).toBe("12.345678");
    expect(formatUsdc(-1000n)).toBe("-0.001000");
    expect(formatUsdc(0n)).toBe("0.000000");
  });
});

describe("hcs_error migration", () => {
  it("adds hcs_error to a database created without it", async () => {
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const Database = (await import("better-sqlite3")).default;
    const path = join(mkdtempSync(join(tmpdir(), "rhizo-")), "old.db");
    const old = new Database(path);
    old.exec("CREATE TABLE ledger_entries (id INTEGER PRIMARY KEY, ts TEXT NOT NULL, env TEXT NOT NULL, kind TEXT NOT NULL, chain TEXT NOT NULL, asset TEXT NOT NULL, amount TEXT NOT NULL, usd_value REAL NOT NULL, counterparty TEXT, tx_id TEXT, explorer_url TEXT, link_status TEXT NOT NULL DEFAULT 'linked', request_id TEXT, decision_id INTEGER, note TEXT, hcs_topic TEXT, hcs_seq INTEGER)");
    old.close();
    const migrated = openDb(path);
    const cols = migrated.prepare("PRAGMA table_info(ledger_entries)").all() as { name: string }[];
    expect(cols.some((c) => c.name === "hcs_error")).toBe(true);
    openDb(path).close();
    migrated.close();
  });
});

describe("listEntries order", () => {
  it("sorts by ts then id descending and paginates stably", () => {
    const ts = ["2026-01-03T00:00:00.000Z", "2026-01-01T00:00:00.000Z", "2026-01-02T00:00:00.000Z", "2026-01-03T00:00:00.000Z"];
    ts.forEach((t, i) => insertEntry(db, { ...base, ts: t, txId: `0.0.9@1.${i}` }));
    const all = listEntries(db, "testnet", 10, 0).map((r) => r.id);
    expect(all).toEqual([4, 1, 3, 2]);
    const paged = [...listEntries(db, "testnet", 2, 0), ...listEntries(db, "testnet", 2, 2)].map((r) => r.id);
    expect(paged).toEqual(all);
  });
});
