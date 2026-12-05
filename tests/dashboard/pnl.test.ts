import request from "supertest";
import type { RequestHandler } from "express";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import { openDb, type Db } from "../../src/db/index.js";
import { insertEntry } from "../../src/db/ledger.js";
import { beginSale, finalizeSale } from "../../src/db/sales.js";
import type { GasDetails, GasItem } from "../../src/dashboard/gas.js";
import { MAX_PNL_POINTS } from "../../src/dashboard/pnl.js";
import { createApp } from "../../src/gateway/app.js";

const cfg = loadConfig({ AGENT_PRIVATE_KEY: `0x${"11".repeat(32)}`, HEDERA_TESTNET_ACCOUNT: "0.0.1234", HCS_TESTNET_LEDGER_TOPIC: "0.0.700", HCS_TESTNET_DECISIONS_TOPIC: "0.0.701" });
const stubPayment: RequestHandler = (_req, res) => void res.status(402).json({});

const item = (sec: number, usd: number, setup: boolean, owner = false): GasItem => ({
  txId: `0.0.1234@${sec}.1`,
  consensusTimestamp: new Date(sec * 1000).toISOString(),
  type: setup ? "CONSENSUSCREATETOPIC" : "CONSENSUSSUBMITMESSAGE",
  label: setup ? "HCS topic created" : "HCS message",
  feeHbar: "0.01000000",
  feeUsd: usd,
  explorerUrl: "https://hashscan.io/x",
  setup,
  owner,
});

function gasDetails(items: GasItem[], extra = 0): GasDetails {
  const sum = (setup: boolean) => items.filter((i) => !i.owner && i.setup === setup).reduce((a, i) => a + i.feeUsd, 0) + (setup ? 0 : extra);
  const ownerUsd = items.filter((i) => i.owner).reduce((a, i) => a + i.feeUsd, 0);
  return { totalHbar: "0", totalUsd: sum(true) + sum(false), setupHbar: "0", setupUsd: sum(true), operatingHbar: "0", operatingUsd: sum(false), ownerHbar: "0", ownerUsd, count: items.length, categories: [], items, truncated: extra > 0 };
}

let db: Db;
const base = { env: "testnet", chain: "hedera", asset: "USDC" } as const;
const t = (sec: number) => new Date(sec * 1000).toISOString();

function seed() {
  const s1 = beginSale(db, { env: "testnet", payer: "0.0.5", paidAtomic: 9000n, customerTx: "0.0.1@1.1", requestId: "a", model: "m1", provider: "p", owner: false });
  finalizeSale(db, s1, { upstreamCostAtomic: 2000n, refundAtomic: 1000n, refundTx: "0.0.1@1.2" });
  const s2 = beginSale(db, { env: "testnet", payer: "0.0.77", paidAtomic: 5000n, customerTx: "0.0.1@2.1", requestId: "b", model: "m1", provider: "p", owner: true });
  finalizeSale(db, s2, { upstreamCostAtomic: 3000n, refundAtomic: 0n });
  insertEntry(db, { ...base, kind: "capital_in", amount: "10.000000", usdValue: 10, ts: t(1_700_000_050) });
  insertEntry(db, { ...base, kind: "agent_inference_cost", amount: "-0.004000", usdValue: -0.004, ts: t(1_700_000_300) });
  insertEntry(db, { ...base, kind: "trade_close", amount: "0.010000", usdValue: 0.01, ts: t(1_700_000_400) });
  insertEntry(db, { ...base, kind: "swap", amount: "-0.001000", usdValue: -0.001, ts: t(1_700_000_500) });
  db.prepare(`UPDATE ledger_entries SET ts = ? WHERE request_id = 'a'`).run(t(1_700_000_100));
  db.prepare(`UPDATE ledger_entries SET ts = ? WHERE request_id = 'b'`).run(t(1_700_000_200));
}

const build = (items: GasItem[], extra = 0) => {
  const d = gasDetails(items, extra);
  return createApp({ cfg, db, upstream: vi.fn(), payment: stubPayment, onSettled: () => {}, gas: { testnet: { current: () => d.totalUsd, currentHbar: () => "0", details: () => d } } });
};

beforeEach(() => {
  db = openDb(":memory:");
  seed();
});

describe("GET /api/pnl", () => {
  const items = [item(1_700_000_010, 0.003, true), item(1_700_000_150, 0.0005, false), item(1_700_000_450, 0.0007, false)];

  it("final cumulative equals the summary net, with and without setup", async () => {
    const app = build(items);
    const sum = (await request(app).get("/api/summary?env=testnet")).body;
    const withSetup = (await request(app).get("/api/pnl?env=testnet&includeSetup=true")).body;
    const without = (await request(app).get("/api/pnl?env=testnet&includeSetup=false")).body;
    expect(sum.netUsd).toBeCloseTo(0.011, 6);
    expect(withSetup.finalUsd).toBeCloseTo(sum.netAfterGasUsd, 6);
    expect(withSetup.points.at(-1).cumulativeUsd).toBeCloseTo(sum.netAfterGasUsd, 6);
    expect(without.finalUsd).toBeCloseTo(sum.netAfterOperatingGasUsd, 6);
    expect(without.points.at(-1).cumulativeUsd).toBeCloseTo(sum.netAfterOperatingGasUsd, 6);
    expect(withSetup.points.map((p: { kind: string }) => p.kind)).toEqual(["setup_cost", "sale", "gas", "agent_inference_cost", "trade_close", "gas", "swap"]);
    expect(without.points.some((p: { kind: string }) => p.kind === "setup_cost")).toBe(false);
    expect(withSetup.capped).toBe(false);
  });

  it("leaves owner-attributed gas out of the series and the net, and puts it in owner cost", async () => {
    const withOwner = [...items, item(1_700_000_220, 0.002, false, true)];
    const app = build(withOwner);
    const sum = (await request(app).get("/api/summary?env=testnet")).body;
    const body = (await request(app).get("/api/pnl?env=testnet")).body;
    const base = (await request(build(items)).get("/api/summary?env=testnet")).body;
    expect(sum.netAfterGasUsd).toBeCloseTo(base.netAfterGasUsd, 6);
    expect(sum.gasUsd).toBeCloseTo(base.gasUsd, 6);
    expect(sum.ownerGasUsd).toBeCloseTo(0.002, 6);
    expect(sum.ownerCostUsd).toBeCloseTo(base.ownerCostUsd + 0.002, 6);
    expect(sum.ownerNetUsd).toBeCloseTo(base.ownerNetUsd - 0.002, 6);
    expect(body.finalUsd).toBeCloseTo(sum.netAfterGasUsd, 6);
    expect(body.points.filter((p: { kind: string }) => p.kind === "gas")).toHaveLength(2);
  });

  it("includes yield as income and keeps the final value equal to the summary net", async () => {
    insertEntry(db, { env: "testnet", kind: "yield", chain: "base", asset: "USDC", amount: "0.020000", usdValue: 0.02, ts: t(1_700_000_600) });
    const app = build([]);
    const sum = (await request(app).get("/api/summary?env=testnet")).body;
    const body = (await request(app).get("/api/pnl?env=testnet")).body;
    expect(body.points.at(-1)).toMatchObject({ kind: "yield", label: "Yield", deltaUsd: 0.02 });
    expect(body.finalUsd).toBeCloseTo(sum.netUsd, 6);
  });

  it("excludes owner sales and capital", async () => {
    const body = (await request(build([])).get("/api/pnl?env=testnet")).body;
    const kinds = body.points.map((p: { kind: string }) => p.kind);
    expect(kinds).toEqual(["sale", "agent_inference_cost", "trade_close", "swap"]);
    expect(body.points[0]).toMatchObject({ label: "Sale: m1", deltaUsd: 0.006 });
  });

  it("keeps the final value equal to the summary when gas items are capped", async () => {
    const app = build(items, 0.25);
    const sum = (await request(app).get("/api/summary?env=testnet")).body;
    const body = (await request(app).get("/api/pnl?env=testnet&includeSetup=false")).body;
    expect(body.finalUsd).toBeCloseTo(sum.netAfterOperatingGasUsd, 6);
    expect(body.startUsd).toBeCloseTo(-0.25, 6);
  });

  it("caps the series and folds older points into the start value", async () => {
    const n = MAX_PNL_POINTS + 50;
    const ins = db.prepare(`INSERT INTO ledger_entries (ts, env, kind, chain, asset, amount, usd_value) VALUES (?, 'testnet', 'revenue', 'hedera', 'USDC', '0.001', 0.001)`);
    db.transaction(() => {
      for (let i = 0; i < n; i++) ins.run(t(1_600_000_000 + i));
    })();
    const app = build([]);
    const sum = (await request(app).get("/api/summary?env=testnet")).body;
    const body = (await request(app).get("/api/pnl?env=testnet")).body;
    expect(body.points).toHaveLength(MAX_PNL_POINTS);
    expect(body).toMatchObject({ capped: true, aggregatedEvents: 54, totalEvents: n + 4 });
    expect(body.startUsd).toBeCloseTo(0.054, 6);
    expect(body.points.at(-1).cumulativeUsd).toBeCloseTo(sum.netUsd, 6);
  });

  it("rejects a bad includeSetup", async () => {
    expect((await request(build([])).get("/api/pnl?includeSetup=maybe")).status).toBe(400);
  });
});
