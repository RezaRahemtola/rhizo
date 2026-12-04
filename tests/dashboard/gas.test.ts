import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import { createGasTracker } from "../../src/dashboard/gas.js";
import { openDb } from "../../src/db/index.js";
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
    createApp({ cfg, db: openDb(":memory:"), upstream: vi.fn(), payment: (_q, _r, next) => next(), onSettled: () => {}, gas: { current: () => gasUsd, currentHbar: () => gasHbar } });

  it("reports gas and net after gas on mainnet only", async () => {
    const main = (await request(build(0.18, "1.50000000")).get("/api/summary?env=mainnet")).body;
    expect(main).toMatchObject({ netUsd: 0, gasUsd: 0.18, gasHbar: "1.50000000", netAfterGasUsd: -0.18 });
    const test = (await request(build(0.18, "1.50000000")).get("/api/summary?env=testnet")).body;
    expect(test).toMatchObject({ gasUsd: null, gasHbar: null, netAfterGasUsd: null });
  });

  it("returns null gas, not an error, before the first mirror read", async () => {
    const res = await request(build(undefined)).get("/api/summary?env=mainnet");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ gasUsd: null, gasHbar: null, netAfterGasUsd: null });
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
    const app = createApp({ cfg, db: openDb(":memory:"), upstream: vi.fn(), payment: (_q, _r, next) => next(), onSettled: () => {}, gas });
    const body = (await request(app).get("/api/gas?env=mainnet")).body;
    const summary = (await request(app).get("/api/summary?env=mainnet")).body;
    expect(body.totalHbar).toBe(summary.gasHbar);
    expect(body.totalUsd).toBe(summary.gasUsd);
    expect(body.count).toBe(6);
    expect(body.truncated).toBe(false);
    expect(body.items.map((i: { label: string }) => i.label)).toEqual(["SOMETHINGNEW", "Transfer", "Account update", "Token association", "HCS message", "Topic created"]);
    expect(body.items[5]).toEqual({
      txId: `${ACCOUNT}@1700000000.000000001`,
      consensusTimestamp: "2023-11-14T22:13:20.000Z",
      type: "CONSENSUSCREATETOPIC",
      label: "Topic created",
      feeHbar: "1.00000000",
      feeUsd: 0.12,
      explorerUrl: "https://hashscan.io/mainnet/transaction/1700000000.000000001",
    });
    const sum = body.items.reduce((a: number, i: { feeUsd: number }) => a + i.feeUsd, 0);
    expect(Math.round(sum * 1e6) / 1e6).toBe(body.totalUsd);
  });

  it("is empty on testnet and without a tracker", async () => {
    const app = createApp({ cfg, db: openDb(":memory:"), upstream: vi.fn(), payment: (_q, _r, next) => next(), onSettled: () => {} });
    const empty = { totalHbar: null, totalUsd: null, count: 0, items: [], truncated: false };
    expect((await request(app).get("/api/gas?env=mainnet")).body).toEqual(empty);
    expect((await request(app).get("/api/gas?env=testnet")).body).toEqual(empty);
  });
});
