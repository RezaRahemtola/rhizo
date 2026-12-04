import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import { createGasTracker, sdkTxId } from "../../src/dashboard/gas.js";
import { ownerTxIds } from "../../src/dashboard/owner-gas.js";
import { beginSale, finalizeSale } from "../../src/db/sales.js";
import { insertDecision, updateDecisionOutcome } from "../../src/db/decisions.js";
import { openDb } from "../../src/db/index.js";
import { insertEntry, setHcsSeq } from "../../src/db/ledger.js";
import { createApp } from "../../src/gateway/app.js";

const ACCOUNT = "0.0.10975873";
const BASE = "https://mirror.test";
// 12 US cents per 1 HBAR.
const RATE = { current_rate: { cent_equivalent: 12, hbar_equivalent: 1 } };

type Route = (url: URL) => unknown;

function mirror(routes: Route[], rate: unknown = RATE) {
  const seen: string[] = [];
  let i = 0;
  const fetchImpl = vi.fn(async (input: string | URL | Request) => {
    const url = new URL(String(input));
    seen.push(url.pathname + url.search);
    if (url.pathname === "/api/v1/network/exchangerate") return Response.json(rate);
    const route = routes[i++];
    if (!route) return new Response("no more", { status: 500 });
    const body = route(url);
    return body instanceof Response ? body : Response.json(body);
  });
  return { fetchImpl: fetchImpl as unknown as typeof fetch, seen };
}

const tx = (payer: string, fee: number, ts: string) => ({ transaction_id: `${payer}-${ts.replace(".", "-")}`, charged_tx_fee: fee, consensus_timestamp: ts });

describe("gas tracker", () => {
  it("follows pagination, counts only fees the agent paid, and converts at the mirror rate", async () => {
    const { fetchImpl, seen } = mirror([
      () => ({
        transactions: [tx(ACCOUNT, 100_000_000, "1.000000001"), tx("0.0.10571514", 999_999_999, "2.000000001")],
        links: { next: `/api/v1/transactions?account.id=${ACCOUNT}&limit=100&order=asc&timestamp=gt:2.000000001` },
      }),
      () => ({ transactions: [tx(ACCOUNT, 50_000_000, "3.000000001")], links: { next: null } }),
    ]);
    const gas = createGasTracker({ account: ACCOUNT, mirrorBase: BASE, fetchImpl });
    await gas.refresh();
    // 1.5 HBAR at $0.12.
    expect(gas.current()).toBe(0.18);
    expect(gas.currentHbar()).toBe("1.50000000");
    expect(seen).toContain(`/api/v1/transactions?account.id=${ACCOUNT}&limit=100&order=asc`);
    expect(seen).toContain(`/api/v1/transactions?account.id=${ACCOUNT}&limit=100&order=asc&timestamp=gt:2.000000001`);
  });

  it("caches for the TTL, then continues from the last consensus timestamp", async () => {
    let now = 0;
    const { fetchImpl, seen } = mirror([
      () => ({ transactions: [tx(ACCOUNT, 100_000_000, "5.000000001")], links: { next: null } }),
      () => ({ transactions: [tx(ACCOUNT, 100_000_000, "6.000000001")], links: { next: null } }),
    ]);
    const gas = createGasTracker({ account: ACCOUNT, mirrorBase: BASE, fetchImpl, ttlMs: 1000, now: () => now });
    await gas.refresh();
    const calls = seen.length;
    now = 500;
    expect(gas.current()).toBe(0.12);
    expect(seen.length).toBe(calls);
    now = 70_000;
    gas.current();
    await vi.waitFor(() => expect(gas.current()).toBe(0.24));
    expect(seen.at(-1)).toContain("timestamp=gt:5.000000001");
  });

  it("keeps the last good value when the mirror fails, and returns undefined before any success", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { fetchImpl } = mirror([
      () => ({ transactions: [tx(ACCOUNT, 200_000_000, "7.000000001")], links: { next: null } }),
      () => new Response("down", { status: 503 }),
    ]);
    const gas = createGasTracker({ account: ACCOUNT, mirrorBase: BASE, fetchImpl, ttlMs: 0 });
    await gas.refresh();
    expect(gas.current()).toBe(0.24);
    await gas.refresh();
    expect(gas.current()).toBe(0.24);

    const broken = createGasTracker({ account: ACCOUNT, mirrorBase: BASE, fetchImpl: mirror([], { current_rate: {} }).fetchImpl });
    await broken.refresh();
    expect(broken.current()).toBeUndefined();
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });
});

describe("/api/summary gas fields", () => {
  const cfg = loadConfig({
    AGENT_PRIVATE_KEY: `0x${"11".repeat(32)}`,
    ENABLED_NETWORKS: "testnet,mainnet",
    HEDERA_TESTNET_ACCOUNT: "0.0.1234",
    HEDERA_MAINNET_ACCOUNT: ACCOUNT,
  });
  const build = (gasUsd: number | undefined, gasHbar?: string) =>
    createApp({ cfg, db: openDb(":memory:"), upstream: vi.fn(), payment: (_q, _r, next) => next(), onSettled: () => {}, gas: { mainnet: { current: () => gasUsd, currentHbar: () => gasHbar } } });

  it("reports gas and net after gas per network", async () => {
    const main = (await request(build(0.18, "1.50000000")).get("/api/summary?env=mainnet")).body;
    expect(main).toMatchObject({ netUsd: 0, gasUsd: 0.18, gasHbar: "1.50000000", netAfterGasUsd: -0.18 });
    const test = (await request(build(0.18, "1.50000000")).get("/api/summary?env=testnet")).body;
    expect(test).toMatchObject({ gasUsd: null, gasHbar: null, netAfterGasUsd: null });
  });

  it("reports testnet gas from the testnet tracker", async () => {
    const app = createApp({ cfg, db: openDb(":memory:"), upstream: vi.fn(), payment: (_q, _r, next) => next(), onSettled: () => {}, gas: { testnet: { current: () => 0.11, currentHbar: () => "0.91807500" } } });
    expect((await request(app).get("/api/summary?env=testnet")).body).toMatchObject({ gasUsd: 0.11, gasHbar: "0.91807500", netAfterGasUsd: -0.11 });
    expect((await request(app).get("/api/summary?env=mainnet")).body).toMatchObject({ gasUsd: null });
  });

  it("returns null gas, not an error, before the first mirror read", async () => {
    const res = await request(build(undefined)).get("/api/summary?env=mainnet");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ gasUsd: null, gasHbar: null, netAfterGasUsd: null });
  });
});

describe("/api/summary capitalBreakdown", () => {
  const cfg = loadConfig({ AGENT_PRIVATE_KEY: `0x${"11".repeat(32)}`, ENABLED_NETWORKS: "testnet,mainnet", HEDERA_TESTNET_ACCOUNT: "0.0.1234", HEDERA_MAINNET_ACCOUNT: ACCOUNT });

  it("nets capital per chain and asset, labels them and skips zero and other envs", async () => {
    const db = openDb(":memory:");
    const e = (env: "testnet" | "mainnet", kind: "capital_in" | "capital_out", chain: string, asset: string, amount: string, usdValue: number) =>
      insertEntry(db, { env, kind, chain, asset, amount, usdValue });
    e("mainnet", "capital_in", "hedera", "HBAR", "100.5", 10);
    e("mainnet", "capital_out", "hedera", "HBAR", "-0.5", -0.05);
    e("mainnet", "capital_in", "hedera", "USDC", "5", 5);
    e("mainnet", "capital_in", "base", "USDC", "7", 7);
    e("mainnet", "capital_in", "base", "ETH", "0.01", 30);
    e("mainnet", "capital_in", "base", "WBTC", "0.001", 100);
    e("mainnet", "capital_in", "hedera", "SAUCE", "3", 1);
    e("mainnet", "capital_out", "hedera", "SAUCE", "-3", -1);
    e("testnet", "capital_in", "hedera", "HBAR", "1", 0.1);
    const app = createApp({ cfg, db, upstream: vi.fn(), payment: (_q, _r, next) => next(), onSettled: () => {} });
    const main = (await request(app).get("/api/summary?env=mainnet")).body.capitalBreakdown;
    expect(main).toEqual([
      { chain: "hedera", asset: "HBAR", label: "HBAR", amount: "100", usd: 9.95 },
      { chain: "hedera", asset: "USDC", label: "USDC (Hedera)", amount: "5", usd: 5 },
      { chain: "base", asset: "USDC", label: "USDC (Base)", amount: "7", usd: 7 },
      { chain: "base", asset: "ETH", label: "ETH (Base)", amount: "0.01", usd: 30 },
      { chain: "base", asset: "WBTC", label: "WBTC (Base)", amount: "0.001", usd: 100 },
    ]);
    expect((await request(app).get("/api/summary?env=testnet")).body.capitalBreakdown).toHaveLength(1);
  });
});

describe("gas tracker page cap", () => {
  it("resumes from the next link after hitting the page cap", async () => {
    const next = (ts: string) => `/api/v1/transactions?account.id=${ACCOUNT}&limit=100&order=asc&timestamp=gt:${ts}`;
    const { fetchImpl, seen } = mirror([
      () => ({ transactions: [], links: { next: next("9.0") } }),
      () => ({ transactions: [tx(ACCOUNT, 100_000_000, "10.000000001")], links: { next: null } }),
    ]);
    const gas = createGasTracker({ account: ACCOUNT, mirrorBase: BASE, fetchImpl, maxPages: 1 });
    await gas.refresh();
    expect(gas.current()).toBe(0);
    await gas.refresh();
    expect(gas.current()).toBe(0.12);
    expect(seen.filter((u) => u.startsWith("/api/v1/transactions")).at(-1)).toBe(next("9.0"));
  });
});

describe("/api/gas", () => {
  const cfg = loadConfig({
    AGENT_PRIVATE_KEY: `0x${"11".repeat(32)}`,
    ENABLED_NETWORKS: "testnet,mainnet",
    HEDERA_TESTNET_ACCOUNT: "0.0.1234",
    HEDERA_MAINNET_ACCOUNT: ACCOUNT,
  });

  it("lists agent-paid transactions newest first with labels, and totals match the summary", async () => {
    const named = (name: string, fee: number, ts: string) => ({ ...tx(ACCOUNT, fee, ts), name });
    const { fetchImpl } = mirror([
      () => ({
        transactions: [
          named("CONSENSUSCREATETOPIC", 100_000_000, "1700000000.000000001"),
          { ...tx("0.0.10571514", 999_999_999, "1700000001.000000001"), name: "CRYPTOTRANSFER" },
          named("CONSENSUSSUBMITMESSAGE", 50_000_000, "1700000002.500000000"),
          named("TOKENASSOCIATE", 10_000_000, "1700000003.000000001"),
          named("CRYPTOUPDATEACCOUNT", 10_000_000, "1700000004.000000001"),
          named("CRYPTOTRANSFER", 10_000_000, "1700000005.000000001"),
          named("SOMETHINGNEW", 10_000_000, "1700000006.000000001"),
        ],
        links: { next: null },
      }),
    ]);
    const gas = createGasTracker({ account: ACCOUNT, mirrorBase: BASE, fetchImpl });
    await gas.refresh();
    const app = createApp({ cfg, db: openDb(":memory:"), upstream: vi.fn(), payment: (_q, _r, next) => next(), onSettled: () => {}, gas: { mainnet: gas } });
    const body = (await request(app).get("/api/gas?env=mainnet")).body;
    const summary = (await request(app).get("/api/summary?env=mainnet")).body;
    expect(body.totalHbar).toBe(summary.gasHbar);
    expect(body.totalUsd).toBe(summary.gasUsd);
    expect(body.count).toBe(6);
    expect(body.truncated).toBe(false);
    expect(body.items.map((i: { label: string }) => i.label)).toEqual(["SOMETHINGNEW", "Transfer", "Account update", "USDC association", "HCS message", "HCS topic created"]);
    expect(body.items[5]).toEqual({
      txId: `${ACCOUNT}@1700000000.000000001`,
      consensusTimestamp: "2023-11-14T22:13:20.000Z",
      type: "CONSENSUSCREATETOPIC",
      label: "HCS topic created",
      feeHbar: "1.00000000",
      feeUsd: 0.12,
      explorerUrl: "https://hashscan.io/mainnet/transaction/1700000000.000000001",
      setup: true,
      owner: false,
    });
    const sum = body.items.reduce((a: number, i: { feeUsd: number }) => a + i.feeUsd, 0);
    expect(Math.round(sum * 1e6) / 1e6).toBe(body.totalUsd);
  });

  it("is empty without a tracker", async () => {
    const app = createApp({ cfg, db: openDb(":memory:"), upstream: vi.fn(), payment: (_q, _r, next) => next(), onSettled: () => {} });
    const empty = { totalHbar: null, totalUsd: null, count: 0, categories: [], items: [], truncated: false };
    expect((await request(app).get("/api/gas?env=mainnet")).body).toEqual(empty);
    expect((await request(app).get("/api/gas?env=testnet")).body).toEqual(empty);
  });
});

describe("setup cost classification", () => {
  const LEDGER = "0.0.900";
  const DECISIONS = "0.0.901";
  const named = (name: string, fee: number, ts: string, extra: Record<string, unknown> = {}) => ({ ...tx(ACCOUNT, fee, ts), name, ...extra });
  const setupTxs = [
    named("CONSENSUSCREATETOPIC", 400, "1.000000001", { entity_id: LEDGER }),
    named("CONSENSUSCREATETOPIC", 400, "2.000000001", { entity_id: DECISIONS }),
    named("CONSENSUSCREATETOPIC", 400, "3.000000001", { entity_id: "0.0.999" }),
    named("TOKENASSOCIATE", 100, "4.000000001"),
    named("CRYPTOUPDATEACCOUNT", 0, "5.000000001"),
    named("CRYPTOTRANSFER", 200, "6.000000001", {
      transfers: [
        { account: "0.0.98", amount: 1 },
        { account: "0.0.802", amount: 200 },
        { account: ACCOUNT, amount: -201 },
      ],
      token_transfers: [],
    }),
    // Operating: HCS message, transfer with a real recipient, transfer carrying tokens.
    named("CONSENSUSSUBMITMESSAGE", 50, "7.000000001"),
    named("CRYPTOTRANSFER", 300, "8.000000001", { transfers: [{ account: "0.0.98", amount: 1 }, { account: "0.0.55", amount: 5 }] }),
    named("CRYPTOTRANSFER", 300, "9.000000001", { transfers: [{ account: "0.0.98", amount: 1 }], token_transfers: [{ token_id: "0.0.456858", amount: -1 }] }),
  ];

  it("splits setup from operating gas and labels setup items", async () => {
    const { fetchImpl } = mirror([() => ({ transactions: setupTxs, links: { next: null } })]);
    const gas = createGasTracker({ account: ACCOUNT, mirrorBase: BASE, fetchImpl, ledgerTopic: LEDGER, decisionsTopic: DECISIONS });
    await gas.refresh();
    const d = gas.details()!;
    const labels = Object.fromEntries(d.items.filter((i) => i.setup).map((i) => [i.consensusTimestamp, i.label]));
    expect(Object.values(labels).sort()).toEqual(["Account activation", "Account update", "Decisions topic created", "HCS topic created", "Ledger topic created", "USDC association"]);
    expect(d.items.filter((i) => !i.setup).map((i) => i.label)).toEqual(["Transfer", "Transfer", "HCS message"]);
    // 1500 setup + 650 operating tinybars.
    expect(d.setupHbar).toBe("0.00001500");
    expect(d.operatingHbar).toBe("0.00000650");
    expect(d.totalHbar).toBe("0.00002150");
    expect(d.setupUsd + d.operatingUsd).toBeCloseTo(d.totalUsd, 6);
    expect(d.categories.map((c) => [c.key, c.label, c.count, c.feeHbar])).toEqual([
      ["hcs_messages", "HCS messages", 1, "0.00000050"],
      ["hcs_topics", "HCS topic creation", 3, "0.00001200"],
      ["transfers", "Refunds & transfers", 2, "0.00000600"],
      ["account_setup", "Account setup", 2, "0.00000300"],
    ]);
    expect(d.categories.reduce((a, c) => a + c.count, 0)).toBe(d.items.filter((i) => Number(i.feeHbar) > 0).length);
  });
});

describe("staking account updates", () => {
  const named = (name: string, fee: number, ts: string) => ({ ...tx(ACCOUNT, fee, ts), name });

  it("labels a stake decision's account update as operating Staking gas and leaves other updates as setup", async () => {
    const { fetchImpl } = mirror([() => ({ transactions: [named("CRYPTOUPDATEACCOUNT", 100, "1.000000001"), named("CRYPTOUPDATEACCOUNT", 469_796, "2.000000001")], links: { next: null } })]);
    const gas = createGasTracker({ account: ACCOUNT, mirrorBase: BASE, fetchImpl, stakeTxs: () => new Map([[`${ACCOUNT}@2.000000001`, 3]]) });
    await gas.refresh();
    const d = gas.details()!;
    expect(d.items.map((i) => [i.label, i.setup])).toEqual([["Staking (node 3)", false], ["Account update", true]]);
    expect(d.setupHbar).toBe("0.00000100");
    expect(d.operatingHbar).toBe("0.00469796");
    expect(d.categories.map((c) => [c.key, c.label, c.count, c.feeHbar])).toEqual([
      ["staking", "Staking", 1, "0.00469796"],
      ["account_setup", "Account setup", 1, "0.00000100"],
    ]);
  });
});

describe("setup gas in /api/summary and /api/entries", () => {
  const cfg = loadConfig({
    AGENT_PRIVATE_KEY: `0x${"11".repeat(32)}`,
    ENABLED_NETWORKS: "testnet,mainnet",
    HEDERA_TESTNET_ACCOUNT: "0.0.1234",
    HEDERA_MAINNET_ACCOUNT: ACCOUNT,
  });
  const item = (sec: number, setup: boolean) => ({
    txId: `${ACCOUNT}@${sec}.0`,
    consensusTimestamp: new Date(sec * 1000).toISOString(),
    type: "X",
    label: setup ? "USDC association" : "HCS message",
    feeHbar: "0.50000000",
    feeUsd: 0.06,
    explorerUrl: `https://hashscan.io/mainnet/transaction/${sec}.000000000`,
    setup,
    owner: false,
  });
  const details = { totalHbar: "2.00000000", totalUsd: 0.24, setupHbar: "1.00000000", setupUsd: 0.12, operatingHbar: "1.00000000", operatingUsd: 0.12, ownerHbar: "0", ownerUsd: 0, count: 4, truncated: false, categories: [], items: [item(40, false), item(30, true), item(20, true), item(10, false)] };
  const testnetDetails = { ...details, items: details.items.map((i) => ({ ...i, explorerUrl: i.explorerUrl.replace("/mainnet/", "/testnet/") })) };
  const build = (db = openDb(":memory:")) =>
    createApp({ cfg, db, upstream: vi.fn(), payment: (_q, _r, next) => next(), onSettled: () => {}, gas: { mainnet: { current: () => 0.24, currentHbar: () => "2.00000000", details: () => details }, testnet: { current: () => 0.24, currentHbar: () => "2.00000000", details: () => testnetDetails } } });

  it("summary splits setup and operating gas on both networks", async () => {
    const main = (await request(build()).get("/api/summary?env=mainnet")).body;
    expect(main).toMatchObject({ gasUsd: 0.24, setupGasUsd: 0.12, setupGasHbar: "1.00000000", operatingGasUsd: 0.12, operatingGasHbar: "1.00000000", netAfterOperatingGasUsd: -0.12, netAfterGasUsd: -0.24 });
    const test = (await request(build()).get("/api/summary?env=testnet")).body;
    expect(test).toMatchObject({ gasUsd: 0.24, setupGasUsd: 0.12, operatingGasUsd: 0.12, netAfterOperatingGasUsd: -0.12 });
  });

  it("merges setup rows into the ts-desc order across pages", async () => {
    const db = openDb(":memory:");
    for (const sec of [35, 25, 15]) insertEntry(db, { ts: new Date(sec * 1000).toISOString(), env: "mainnet", kind: "revenue", chain: "hedera", asset: "USDC", amount: "1.000000", usdValue: 1 });
    const app = build(db);
    const all = (await request(app).get("/api/entries?env=mainnet&limit=10")).body;
    expect(all.map((r: any) => r.ts.slice(14, 19))).toEqual(["00:35", "00:30", "00:25", "00:20", "00:15"]);
    expect(all.map((r: any) => r.kind)).toEqual(["revenue", "setup_cost", "revenue", "setup_cost", "revenue"]);
    expect(all[1]).toMatchObject({ chain: "hedera", asset: "HBAR", amount: "-0.50000000", usdValue: -0.06, note: "USDC association", txId: `${ACCOUNT}@30.0`, hcsSeq: null, hcsTopic: null });
    expect(all[1].explorerUrl).toContain("hashscan.io/mainnet");
    const p1 = (await request(app).get("/api/entries?env=mainnet&limit=2&offset=0")).body;
    const p2 = (await request(app).get("/api/entries?env=mainnet&limit=2&offset=2")).body;
    const p3 = (await request(app).get("/api/entries?env=mainnet&limit=2&offset=4")).body;
    expect([...p1, ...p2, ...p3].map((r: any) => r.id)).toEqual(all.map((r: any) => r.id));
    expect(new Set(all.map((r: any) => r.id)).size).toBe(5);
  });

  it("adds setup rows on testnet with testnet HashScan links", async () => {
    const db = openDb(":memory:");
    insertEntry(db, { env: "testnet", kind: "revenue", chain: "hedera", asset: "USDC", amount: "1.000000", usdValue: 1 });
    const rows = (await request(build(db)).get("/api/entries?env=testnet")).body;
    expect(rows.filter((r: any) => r.kind === "setup_cost")).toHaveLength(2);
    expect(rows.find((r: any) => r.kind === "setup_cost").explorerUrl).toContain("hashscan.io/testnet");
  });
});

describe("staking rows in /api/entries", () => {
  const cfg = loadConfig({
    AGENT_PRIVATE_KEY: `0x${"11".repeat(32)}`,
    ENABLED_NETWORKS: "mainnet",
    HEDERA_MAINNET_ACCOUNT: ACCOUNT,
    HCS_MAINNET_DECISIONS_TOPIC: "0.0.777",
  });
  const gasItem = (sec: number, label: string, setup: boolean) => ({
    txId: `${ACCOUNT}@${sec}.0`,
    consensusTimestamp: new Date(sec * 1000).toISOString(),
    type: "CRYPTOUPDATEACCOUNT",
    label,
    feeHbar: "0.00469796",
    feeUsd: 0.0005,
    explorerUrl: `https://hashscan.io/mainnet/transaction/${sec}.000000000`,
    setup,
    owner: false,
  });
  const details = { totalHbar: "0", totalUsd: 0, setupHbar: "0", setupUsd: 0, operatingHbar: "0", operatingUsd: 0, ownerHbar: "0", ownerUsd: 0, count: 3, truncated: false, categories: [], items: [gasItem(30, "Staking (node 3)", false), gasItem(20, "Account update", true), gasItem(10, "Staking (node 5)", false)] };

  it("returns a staking row per executed stake decision, linked to it, ordered and paged with the rest", async () => {
    const db = openDb(":memory:");
    const id = insertDecision(db, { cycleId: "c1", env: "mainnet", action: "stake_hbar" });
    updateDecisionOutcome(db, id, `executed: staked to node 3, tx ${ACCOUNT}@30.0`, "ok");
    db.prepare(`UPDATE decisions SET hcs_topic = '0.0.777', hcs_seq = 42 WHERE id = ?`).run(id);
    insertEntry(db, { ts: new Date(25_000).toISOString(), env: "mainnet", kind: "revenue", chain: "hedera", asset: "USDC", amount: "1.000000", usdValue: 1 });
    const app = createApp({ cfg, db, upstream: vi.fn(), payment: (_q, _r, next) => next(), onSettled: () => {}, gas: { mainnet: { current: () => 0, currentHbar: () => "0", details: () => details } } });
    const all = (await request(app).get("/api/entries?env=mainnet")).body;
    expect(all.map((r: any) => r.kind)).toEqual(["staking", "revenue", "setup_cost"]);
    expect(all[0]).toMatchObject({ chain: "hedera", asset: "HBAR", amount: "-0.00469796", usdValue: -0.0005, note: "Staking (node 3)", txId: `${ACCOUNT}@30.0`, decisionId: id, hcsTopic: "0.0.777", hcsSeq: 42, gasType: "CRYPTOUPDATEACCOUNT" });
    expect(all[0].explorerUrl).toContain("hashscan.io/mainnet/transaction");
    expect(all[0].hcsMirrorUrl).toContain("/topics/0.0.777/messages/42");
    const pages = [0, 1, 2].map((o) => request(app).get(`/api/entries?env=mainnet&limit=1&offset=${o}`));
    const ids = (await Promise.all(pages)).map((r) => r.body[0].id);
    expect(ids).toEqual(all.map((r: any) => r.id));
    expect(new Set(ids).size).toBe(3);
  });

  it("omits staking gas items that match no executed decision", async () => {
    const app = createApp({ cfg, db: openDb(":memory:"), upstream: vi.fn(), payment: (_q, _r, next) => next(), onSettled: () => {}, gas: { mainnet: { current: () => 0, currentHbar: () => "0", details: () => details } } });
    const rows = (await request(app).get("/api/entries?env=mainnet")).body;
    expect(rows.map((r: any) => r.kind)).toEqual(["setup_cost"]);
  });
});

describe("testnet gas tracker", () => {
  it("reads the testnet account from the testnet mirror, rates at mainnet, links testnet HashScan", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      urls.push(url.origin + url.pathname);
      if (url.pathname === "/api/v1/network/exchangerate") return Response.json(RATE);
      return Response.json({ transactions: [{ ...tx("0.0.1234", 100_000_000, "1700000000.000000001"), name: "CONSENSUSSUBMITMESSAGE" }], links: { next: null } });
    }) as unknown as typeof fetch;
    const gas = createGasTracker({ account: "0.0.1234", network: "testnet", fetchImpl });
    await gas.refresh();
    expect(urls).toContain("https://mainnet.mirrornode.hedera.com/api/v1/network/exchangerate");
    expect(urls).toContain("https://testnet.mirrornode.hedera.com/api/v1/transactions");
    expect(gas.current()).toBe(0.12);
    expect(gas.details()!.items[0]!.explorerUrl).toBe("https://hashscan.io/testnet/transaction/1700000000.000000001");
  });
});

describe("owner-attributed gas", () => {
  const named = (name: string, fee: number, ts: string) => ({ ...tx(ACCOUNT, fee, ts), name });

  it("moves owner transactions out of the totals into the owner category, whatever the id spelling", async () => {
    const { fetchImpl } = mirror([
      () => ({
        transactions: [named("CONSENSUSSUBMITMESSAGE", 100_000_000, "1.000000001"), named("CONSENSUSSUBMITMESSAGE", 200_000_000, "2.000000001"), named("CRYPTOTRANSFER", 300_000_000, "3.000000001")],
        links: { next: null },
      }),
    ]);
    const gas = createGasTracker({ account: ACCOUNT, mirrorBase: BASE, fetchImpl, ownerTxs: () => new Set([`${ACCOUNT}-2-000000001`, `${ACCOUNT}@3.1`]) });
    await gas.refresh();
    const d = gas.details()!;
    expect(gas.currentHbar()).toBe("1.00000000");
    expect(d).toMatchObject({ totalHbar: "1.00000000", operatingHbar: "1.00000000", ownerHbar: "5.00000000", count: 3 });
    expect(d.items.map((i) => i.owner)).toEqual([true, true, false]);
    expect(d.categories.map((c) => [c.key, c.count, c.feeHbar])).toEqual([
      ["hcs_messages", 1, "1.00000000"],
      ["owner", 2, "5.00000000"],
    ]);
  });

  it("reassigns a fee counted earlier once its row is attributed", async () => {
    let now = 0;
    let owned = new Set<string>();
    const { fetchImpl } = mirror([
      () => ({ transactions: [named("CONSENSUSSUBMITMESSAGE", 100_000_000, "1.000000001")], links: { next: null } }),
      () => ({ transactions: [], links: { next: null } }),
    ]);
    const gas = createGasTracker({ account: ACCOUNT, mirrorBase: BASE, fetchImpl, ttlMs: 1, now: () => now, ownerTxs: () => owned });
    await gas.refresh();
    expect(gas.details()!.totalHbar).toBe("1.00000000");
    owned = new Set([`${ACCOUNT}@1.000000001`]);
    now = 10;
    await gas.refresh();
    expect(gas.details()).toMatchObject({ totalHbar: "0.00000000", ownerHbar: "1.00000000" });
  });

  it("normalizes mirror, SDK and unpadded transaction ids to one form", () => {
    expect(sdkTxId("0.0.5-1700000000-123456789")).toBe("0.0.5@1700000000.123456789");
    expect(sdkTxId("0.0.5@1700000000.123456789")).toBe("0.0.5@1700000000.123456789");
    expect(sdkTxId("0.0.5@1700000000.42")).toBe("0.0.5@1700000000.000000042");
    expect(sdkTxId("0.0.5-1700000000-000000042?scheduled")).toBe("0.0.5@1700000000.000000042");
  });
});

describe("owner transaction ids", () => {
  const cfgDb = () => openDb(":memory:");
  const base = { env: "testnet" as const, chain: "hedera", asset: "USDC", amount: "0.001", usdValue: 0.001 };

  it("collects refund transfers and HCS submit ids of owner rows only, resolving and caching missing ones", async () => {
    const db = cfgDb();
    const own = beginSale(db, { env: "testnet", payer: "0.0.77", paidAtomic: 5000n, customerTx: "0.0.1@2.1", requestId: "b", model: "m", provider: "p", owner: true });
    finalizeSale(db, own, { upstreamCostAtomic: 0n, refundAtomic: 5000n, refundTx: "0.0.9-3-1" });
    setHcsSeq(db, "ledger_entries", own, "0.0.700", 4);
    const ext = beginSale(db, { env: "testnet", payer: "0.0.5", paidAtomic: 5000n, customerTx: "0.0.1@3.1", requestId: "c", model: "m", provider: "p", owner: false });
    finalizeSale(db, ext, { upstreamCostAtomic: 0n, refundAtomic: 5000n, refundTx: "0.0.9@4.1" });
    setHcsSeq(db, "ledger_entries", ext, "0.0.700", 5, "0.0.9@5.000000001");
    const rev = insertEntry(db, { ...base, kind: "owner_revenue" });
    setHcsSeq(db, "ledger_entries", rev, "0.0.700", 6, "0.0.9@6.000000001");
    const { fetchImpl, seen } = mirror([() => ({ chunk_info: { initial_transaction_id: { account_id: "0.0.9", transaction_valid_start: "7.000000001" } } })]);
    const ids = await ownerTxIds(db, "testnet", { mirrorBase: BASE, fetchImpl });
    expect([...ids].sort()).toEqual(["0.0.9@3.000000001", "0.0.9@6.000000001", "0.0.9@7.000000001"].sort());
    expect(seen).toEqual(["/api/v1/topics/0.0.700/messages/4"]);
    await ownerTxIds(db, "testnet", { mirrorBase: BASE, fetchImpl });
    expect(seen).toHaveLength(1);
  });

  it("falls back to the transaction at the message timestamp when there is no chunk info", async () => {
    const db = cfgDb();
    const rev = insertEntry(db, { ...base, kind: "owner_revenue" });
    setHcsSeq(db, "ledger_entries", rev, "0.0.700", 1);
    const { fetchImpl } = mirror([
      () => ({ consensus_timestamp: "8.000000002", chunk_info: null }),
      () => ({ transactions: [{ transaction_id: "0.0.9-8-000000001", name: "CONSENSUSSUBMITMESSAGE" }] }),
    ]);
    expect([...(await ownerTxIds(db, "testnet", { mirrorBase: BASE, fetchImpl }))]).toEqual(["0.0.9@8.000000001"]);
  });
});
