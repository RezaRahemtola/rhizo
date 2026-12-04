import { beforeEach, describe, expect, it } from "vitest";
import { openDb, type Db } from "../../src/db/index.js";
import { insertEntry, listEntries, summary, unpublished } from "../../src/db/ledger.js";
import { beginSale, finalizeSale, markPendingSalesOwed, recordFlatSale, SaleReplayError, type SaleStart } from "../../src/db/sales.js";
import { encodeLedger } from "../../src/hcs/encode.js";

let db: Db;
beforeEach(() => {
  db = openDb(":memory:");
});

const start = (over: Partial<SaleStart> = {}): SaleStart => ({
  env: "mainnet",
  payer: "0.0.4242",
  paidAtomic: 13517n,
  customerTx: "0.0.10571514@1796348432.213499562",
  requestId: "r1",
  model: "anthropic/claude-haiku-4.5",
  provider: "blockrun",
  owner: false,
  ...over,
});

describe("sales", () => {
  it("begins pending with the worst case (full refund, no cost) and is not published", () => {
    const id = beginSale(db, start());
    const [row] = listEntries(db, "mainnet", 10, 0);
    expect(row).toMatchObject({
      id,
      kind: "sale",
      chain: "hedera",
      amount: "0.013517",
      usdValue: 0,
      counterparty: "0.0.4242",
      txId: "0.0.10571514@1796348432.213499562",
      explorerUrl: "https://hashscan.io/mainnet/transaction/0.0.10571514-1796348432-213499562",
      model: "anthropic/claude-haiku-4.5",
      upstreamProvider: "blockrun",
      upstreamCost: "0.000000",
      refundAmount: "0.013517",
      margin: "0.000000",
      saleStatus: "pending",
    });
    expect(unpublished(db, "ledger_entries", 10)).toHaveLength(0);
  });

  it("finalizes in place with cost, refund, margin and links, then publishes once", () => {
    const id = beginSale(db, start());
    finalizeSale(db, id, { upstreamCostAtomic: 2000n, upstreamTx: "0xabc", refundAtomic: 8517n, refundTx: "0.0.5678@1.2" });
    const rows = listEntries(db, "mainnet", 10, 0);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      usdValue: 0.005,
      linkStatus: "linked",
      upstreamCost: "0.002000",
      upstreamTx: "0xabc",
      upstreamExplorerUrl: "https://basescan.org/tx/0xabc",
      upstreamLink: "linked",
      refundAmount: "0.008517",
      refundTx: "0.0.5678@1.2",
      refundExplorerUrl: "https://hashscan.io/mainnet/transaction/0.0.5678-1-2",
      margin: "0.003000",
      saleStatus: "final",
    });
    expect(unpublished(db, "ledger_entries", 10)).toHaveLength(1);
  });

  it("keeps a computed upstream cost pending and an owed refund visible", () => {
    const id = beginSale(db, start({ provider: "libertai" }));
    finalizeSale(db, id, { upstreamCostAtomic: 5000n, refundAtomic: 0n });
    expect(listEntries(db, "mainnet", 10, 0)[0]).toMatchObject({ linkStatus: "pending", upstreamLink: "pending", upstreamTx: null, margin: "0.008517" });
    const id2 = beginSale(db, start({ customerTx: "0.0.1@2.2" }));
    finalizeSale(db, id2, { upstreamCostAtomic: 0n, refundAtomic: 13517n, refundTx: "0.0.5678@3.3", owed: true });
    expect(listEntries(db, "mainnet", 10, 0)[0]).toMatchObject({ saleStatus: "refund_owed", refundTx: "0.0.5678@3.3", usdValue: 0 });
  });

  it("notes the upstream x402 scheme, after any existing note", () => {
    const id = beginSale(db, start());
    finalizeSale(db, id, { upstreamCostAtomic: 2010n, upstreamTx: "0xabc", refundAtomic: 0n, upstreamScheme: "exact" });
    expect(listEntries(db, "mainnet", 10, 0)[0]!.note).toBe("upstream x402 exact");
    const owner = beginSale(db, start({ customerTx: "0.0.1@9.9", owner: true }));
    finalizeSale(db, owner, { upstreamCostAtomic: 2000n, refundAtomic: 0n, upstreamScheme: "upto" });
    expect(listEntries(db, "mainnet", 10, 0).find((r) => r.id === owner)!.note).toMatch(/^owner payment.*; upstream x402 upto$/);
    const plain = beginSale(db, start({ customerTx: "0.0.1@8.8" }));
    finalizeSale(db, plain, { upstreamCostAtomic: 0n, refundAtomic: 13517n });
    expect(listEntries(db, "mainnet", 10, 0).find((r) => r.id === plain)!.note).toBeNull();
  });

  it("refuses a replayed customer tx, including one recorded under a legacy kind", () => {
    beginSale(db, start());
    expect(() => beginSale(db, start({ requestId: "r2" }))).toThrow(SaleReplayError);
    insertEntry(db, { env: "mainnet", kind: "owner_revenue", chain: "hedera", asset: "USDC", amount: "0.003", usdValue: 0.003, txId: "0.0.9@9.9" });
    expect(() => beginSale(db, start({ customerTx: "0.0.9@9.9" }))).toThrow(SaleReplayError);
    expect(listEntries(db, "mainnet", 10, 0)).toHaveLength(2);
  });

  it("records flat sales final, with no cost or refund", () => {
    recordFlatSale(db, start({ env: "testnet", paidAtomic: 2000n, provider: "blockrun", model: "nvidia/nemotron-3-super-120b" }));
    expect(listEntries(db, "testnet", 10, 0)[0]).toMatchObject({
      kind: "sale",
      amount: "0.002000",
      usdValue: 0.002,
      upstreamCost: "0.000000",
      refundAmount: "0.000000",
      margin: "0.002000",
      saleStatus: "final",
      linkStatus: "linked",
    });
  });

  it("uses owner_sale for owner payers", () => {
    recordFlatSale(db, start({ owner: true }));
    expect(listEntries(db, "mainnet", 10, 0)[0]).toMatchObject({ kind: "owner_sale", note: "owner payment" });
  });

  it("at boot marks every pending sale refund_owed with cost unknown, however recent", () => {
    const old = beginSale(db, start());
    db.prepare(`UPDATE ledger_entries SET ts = ? WHERE id = ?`).run(new Date(Date.now() - 60 * 60_000).toISOString(), old);
    const fresh = beginSale(db, start({ customerTx: "0.0.1@5.5", owner: true }));
    const done = beginSale(db, start({ customerTx: "0.0.1@6.6" }));
    finalizeSale(db, done, { upstreamCostAtomic: 2000n, upstreamTx: "0xabc", refundAtomic: 0n });
    const stale = markPendingSalesOwed(db);
    expect(stale.map((s) => s.id).sort()).toEqual([old, fresh]);
    expect(stale[0]).toMatchObject({ txId: expect.any(String), payer: "0.0.4242", amount: "0.013517" });
    const byId = Object.fromEntries(listEntries(db, "mainnet", 10, 0).map((r) => [r.id, r]));
    expect(byId[old]).toMatchObject({ saleStatus: "refund_owed", upstreamCost: null, margin: null, note: "cost unknown", linkStatus: "pending" });
    expect(byId[fresh]).toMatchObject({ kind: "owner_sale", saleStatus: "refund_owed", note: "owner payment; cost unknown" });
    expect(byId[done]!.saleStatus).toBe("final");
    expect(markPendingSalesOwed(db)).toHaveLength(0);
    const msg = JSON.parse(encodeLedger(byId[old]!));
    expect(msg).toMatchObject({ st: "refund_owed", why: "cost unknown", rf: "0.013517" });
    expect(msg.uc).toBeUndefined();
    expect(msg.net).toBeUndefined();
    expect(unpublished(db, "ledger_entries", 10).map((r) => r.id).sort()).toEqual([old, fresh, done].sort());
  });
});

describe("summary with sales", () => {
  it("counts external sales as paid minus refund, upstream cost as cost, owner sales in owner fields, legacy rows too", () => {
    const a = beginSale(db, start());
    finalizeSale(db, a, { upstreamCostAtomic: 2000n, upstreamTx: "0xabc", refundAtomic: 8517n, refundTx: "0.0.5678@1.2" });
    const b = beginSale(db, start({ customerTx: "0.0.1@2.2", owner: true, payer: "0.0.10975876" }));
    finalizeSale(db, b, { upstreamCostAtomic: 5000n, refundAtomic: 0n });
    recordFlatSale(db, start({ customerTx: "0.0.1@3.3", paidAtomic: 3000n, payer: "0.0.777" }));
    insertEntry(db, { env: "mainnet", kind: "owner_revenue", chain: "hedera", asset: "USDC", amount: "0.002000", usdValue: 0.002, txId: "0.0.1@4.4", counterparty: "0.0.10975876" });
    const s = summary(db, "mainnet");
    expect(s.revenueUsd).toBe(0.008);
    expect(s.costsUsd).toBe(0.002);
    expect(s.netUsd).toBe(0.006);
    expect(s.ownerRevenueUsd).toBe(0.015517);
    expect(s.ownerCostUsd).toBe(0.005);
    expect(s.ownerNetUsd).toBe(0.010517);
    expect(s.ownerRequests).toBe(2);
    expect(s.paidRequests).toBe(2);
    expect(s.uniquePayers).toBe(2);
    expect(s.ownerPayers).toBe(1);
    expect(s.hederaTxCount).toBe(5);
  });
});

describe("summary owner split", () => {
  it("keeps owner sales and legacy owner upstream costs out of external revenue, costs and net", () => {
    const owner = beginSale(db, start({ owner: true, payer: "0.0.10975876" }));
    finalizeSale(db, owner, { upstreamCostAtomic: 2000n, upstreamTx: "0xabc", refundAtomic: 9264n, refundTx: "0.0.5678@1.1" });
    insertEntry(db, { env: "mainnet", kind: "owner_revenue", chain: "hedera", asset: "USDC", amount: "0.013517", usdValue: 0.013517, txId: "0.0.1@7.7", requestId: "legacy-owner", note: "owner payment" });
    insertEntry(db, { env: "mainnet", kind: "upstream_cost", chain: "base", asset: "USDC", amount: "-0.002000", usdValue: -0.002, requestId: "legacy-owner" });
    insertEntry(db, { env: "mainnet", kind: "refund", chain: "hedera", asset: "USDC", amount: "-0.010117", usdValue: -0.010117, requestId: "legacy-owner", note: "owner payment" });
    insertEntry(db, { env: "mainnet", kind: "revenue", chain: "hedera", asset: "USDC", amount: "0.006000", usdValue: 0.006, txId: "0.0.1@8.8", requestId: "legacy-ext", counterparty: "0.0.5" });
    insertEntry(db, { env: "mainnet", kind: "upstream_cost", chain: "base", asset: "USDC", amount: "-0.005000", usdValue: -0.005, requestId: "legacy-ext" });
    const s = summary(db, "mainnet");
    expect(s.revenueUsd).toBe(0.006);
    expect(s.costsUsd).toBe(0.005);
    expect(s.netUsd).toBe(0.001);
    expect(s.ownerRequests).toBe(2);
    expect(s.ownerRevenueUsd).toBe(0.007653);
    expect(s.ownerCostUsd).toBe(0.004);
    expect(s.ownerNetUsd).toBe(0.003653);
  });
});

describe("summary legacy upstream cost without request id", () => {
  it("counts it as an external cost even when owner_revenue rows have request ids", () => {
    insertEntry(db, { env: "mainnet", kind: "owner_revenue", chain: "hedera", asset: "USDC", amount: "0.006000", usdValue: 0.006, requestId: "owner-1" });
    insertEntry(db, { env: "mainnet", kind: "upstream_cost", chain: "base", asset: "USDC", amount: "-0.002000", usdValue: -0.002, requestId: "owner-1" });
    insertEntry(db, { env: "mainnet", kind: "upstream_cost", chain: "base", asset: "USDC", amount: "-0.004000", usdValue: -0.004 });
    insertEntry(db, { env: "mainnet", kind: "hedera_fee", chain: "hedera", asset: "HBAR", amount: "-0.001", usdValue: -0.001 });
    const s = summary(db, "mainnet");
    expect(s.costsUsd).toBe(0.005);
    expect(s.ownerCostUsd).toBe(0.002);
  });
});

describe("sale HCS message", () => {
  it("is compact, carries amounts and tx ids, and marks a computed cost", () => {
    const id = beginSale(db, start({ provider: "libertai", model: "zai/glm-5.3-flash" }));
    finalizeSale(db, id, { upstreamCostAtomic: 5000n, refundAtomic: 0n });
    const msg = JSON.parse(encodeLedger(listEntries(db, "mainnet", 1, 0)[0]!));
    expect(msg).toEqual({
      v: 1,
      t: "sale",
      ts: expect.any(String),
      id,
      env: "mainnet",
      paid: "0.013517",
      tx: "0.0.10571514@1796348432.213499562",
      payer: "0.0.4242",
      model: "zai/glm-5.3-flash",
      up: "libertai",
      uc: "0.005000",
      utx: "computed",
      rf: "0.000000",
      net: "0.008517",
    });
  });

  it("stays within 1024 bytes with long ids", () => {
    const id = beginSale(db, start({ model: "x".repeat(900) }));
    finalizeSale(db, id, { upstreamCostAtomic: 2000n, upstreamTx: `0x${"a".repeat(64)}`, refundAtomic: 1n, refundTx: "0.0.5678@1796348437.434756470", owed: true });
    const raw = encodeLedger(listEntries(db, "mainnet", 1, 0)[0]!);
    expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(1024);
    expect(JSON.parse(raw)).toMatchObject({ st: "refund_owed", utx: `0x${"a".repeat(64)}` });
  });
});

describe("schema", () => {
  it("indexes ledger_entries by tx_id", () => {
    const idx = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'ledger_entries'`).all() as { name: string }[];
    expect(idx.map((i) => i.name)).toContain("idx_ledger_tx");
  });
});
