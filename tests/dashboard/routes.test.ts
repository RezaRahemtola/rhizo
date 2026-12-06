import request from "supertest";
import type { RequestHandler } from "express";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import { openDb, type Db } from "../../src/db/index.js";
import { insertDecision } from "../../src/db/decisions.js";
import { insertEntry, setHcsSeq } from "../../src/db/ledger.js";
import { createApp } from "../../src/gateway/app.js";
import express from "express";
import { dashboardRoutes } from "../../src/dashboard/routes.js";
import { treasuryRoutes } from "../../src/dashboard/treasury.js";
import { AAVE_POOL } from "../../src/base/aave.js";
import { SAUCER_V1 } from "../../src/treasury/saucerswap-v1.js";
import { aave, state } from "../agent/fixtures.js";

const cfg = loadConfig({
  AGENT_PRIVATE_KEY: `0x${"11".repeat(32)}`,
  HEDERA_TESTNET_ACCOUNT: "0.0.1234",
  HCS_TESTNET_LEDGER_TOPIC: "0.0.700",
  HCS_TESTNET_DECISIONS_TOPIC: "0.0.701",
  CORS_ORIGINS: "https://rhizo.reza.dev, http://localhost:5173",
});

const stubPayment: RequestHandler = (_req, res) => {
  res.status(402).json({ error: "payment required" });
};

const entry = { env: "testnet", kind: "revenue", chain: "hedera", asset: "USDC", amount: "0.002000", usdValue: 0.002 } as const;

let db: Db;
const build = () => createApp({ cfg, db, upstream: vi.fn(), payment: stubPayment, onSettled: () => {} });
beforeEach(() => {
  db = openDb(":memory:");
});

describe("dashboard api", () => {
  it("summary returns the summary shape", async () => {
    insertEntry(db, { ...entry, counterparty: "0.0.9", txId: "0.0.9@1.1" });
    const res = await request(build()).get("/api/summary?env=testnet");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      computeCredits: { count: 0, volumeUsd: 0, revenueUsd: 0, costUsd: 0, marginUsd: 0 },
      revenueUsd: 0.002,
      costsUsd: 0,
      agentInferenceUsd: 0,
      yieldUsd: 0,
      ownerRevenueUsd: 0,
      ownerRequests: 0,
      ownerCostUsd: 0,
      ownerNetUsd: 0,
      gasUsd: null,
      gasHbar: null,
      netAfterGasUsd: null,
      setupGasUsd: null,
      setupGasHbar: null,
      operatingGasUsd: null,
      operatingGasHbar: null,
      netAfterOperatingGasUsd: null,
      ownerGasUsd: null,
      ownerGasHbar: null,
      capitalInUsd: 0,
      capitalOutUsd: 0,
      capitalBreakdown: [],
      netUsd: 0.002,
      uniquePayers: 1,
      ownerPayers: 0,
      paidRequests: 1,
      hederaTxCount: 1,
    });
  });

  it("env defaults to the first enabled network; invalid env is 400", async () => {
    const app = build();
    expect((await request(app).get("/api/summary")).status).toBe(200);
    const bad = await request(app).get("/api/summary?env=nope");
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBeTruthy();
    expect((await request(app).get("/api/summary?env=mainnet")).status).toBe(400);
  });

  it("entries paginates newest first with links", async () => {
    for (let i = 1; i <= 5; i++) {
      const id = insertEntry(db, { ...entry, txId: `0.0.9@1.${i}`, explorerUrl: `https://hashscan.io/testnet/transaction/${i}` });
      if (i === 5) setHcsSeq(db, "ledger_entries", id, "0.0.700", 42);
    }
    const app = build();
    const a = await request(app).get("/api/entries?limit=2&offset=0");
    expect(a.body.map((r: any) => r.id)).toEqual([5, 4]);
    expect(a.body[0]).toMatchObject({
      usdValue: 0.002,
      hcsTopic: "0.0.700",
      hcsSeq: 42,
      hcsExplorerUrl: "https://hashscan.io/testnet/topic/0.0.700",
      hcsMirrorUrl: "https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.700/messages/42",
    });
    const b = await request(app).get("/api/entries?limit=2&offset=2");
    expect(b.body.map((r: any) => r.id)).toEqual([3, 2]);
    expect((await request(app).get("/api/entries?limit=9999")).body).toHaveLength(5);
    expect((await request(app).get("/api/entries?limit=abc")).status).toBe(400);
  });

  it("limit is capped at 200", async () => {
    for (let i = 0; i < 205; i++) insertEntry(db, entry);
    const res = await request(build()).get("/api/entries?limit=1000");
    expect(res.body).toHaveLength(200);
  });

  it("decisions lists newest first with hcs links", async () => {
    insertDecision(db, { cycleId: "c1", env: "testnet", action: "hold" });
    const id = insertDecision(db, { cycleId: "c2", env: "testnet", action: "open" });
    setHcsSeq(db, "decisions", id, "0.0.701", 7);
    const res = await request(build()).get("/api/decisions?limit=10");
    expect(res.body.map((d: any) => d.cycleId)).toEqual(["c2", "c1"]);
    expect(res.body[0]).toMatchObject({ hcsTopic: "0.0.701", hcsSeq: 7 });
    expect(res.body[0].hcsMirrorUrl).toContain("/topics/0.0.701/messages/7");
  });

  it("decisions and treasury return the requested network's data", async () => {
    const both = loadConfig({
      AGENT_PRIVATE_KEY: `0x${"11".repeat(32)}`,
      ENABLED_NETWORKS: "testnet,mainnet",
      AGENT_NETWORKS: "testnet",
      AGENT_ENABLED: "true",
    });
    insertDecision(db, { cycleId: "t", env: "testnet", action: "stake_hbar" });
    insertDecision(db, { cycleId: "m", env: "mainnet", action: "hold" });
    insertEntry(db, { env: "mainnet", kind: "swap", chain: "hedera", asset: "USDC", amount: "1.000000", usdValue: 0 });
    const app = express();
    app.use("/api", dashboardRoutes(both, db));
    const observed = { testnet: state({ env: "testnet" }), mainnet: state() };
    app.use("/api", treasuryRoutes(both, db, { testnet: { get: async () => observed.testnet }, mainnet: { get: async () => observed.mainnet } }));
    expect((await request(app).get("/api/decisions?env=testnet")).body.map((d: any) => d.cycleId)).toEqual(["t"]);
    expect((await request(app).get("/api/decisions?env=mainnet")).body.map((d: any) => d.cycleId)).toEqual(["m"]);
    const t = (await request(app).get("/api/treasury?env=testnet")).body;
    expect(t.state.env).toBe("testnet");
    expect(t.swaps).toEqual([]);
    expect(t.agent).toMatchObject({ enabled: true, escalationModel: null, stakingOnly: true });
    const m = (await request(app).get("/api/treasury?env=mainnet")).body;
    expect(m.state.env).toBe("mainnet");
    expect(m.swaps).toHaveLength(1);
    expect(m.agent).toMatchObject({ enabled: false, escalationModel: "deepseek/deepseek-reasoner", stakingOnly: false });
  });

  it("treasury returns the Aave state and the Aave and LP ledger rows", async () => {
    const base = { env: "mainnet", chain: "base", asset: "USDC", amount: "1.000000", usdValue: 1 } as const;
    insertEntry(db, { ...base, kind: "transfer", counterparty: AAVE_POOL, txId: "0xa" });
    insertEntry(db, { ...base, kind: "yield", counterparty: AAVE_POOL, txId: "0xb" });
    insertEntry(db, { ...base, chain: "hedera", kind: "transfer", counterparty: SAUCER_V1.mainnet.pair, txId: "0.0.9@1.1" });
    insertEntry(db, { ...base, kind: "transfer", counterparty: "0xother" });
    insertEntry(db, { ...base, env: "testnet", kind: "yield", counterparty: AAVE_POOL });
    insertEntry(db, { ...base, kind: "swap", asset: "ETH" });
    const app = express();
    app.use("/api", treasuryRoutes(cfg, db, { mainnet: { get: async () => state({ aave: aave(), ethUsd: 3000 }) } }));
    const m = (await request(app).get("/api/treasury?env=mainnet")).body;
    expect(m.state.aave).toMatchObject({ principalUsd: 20, valueUsd: 20.1, earnedUsd: 0.1, apr: 0.029 });
    expect(m.state.ethUsd).toBe(3000);
    expect(m.defi.map((r: any) => [r.kind, r.txId]).sort()).toEqual([["transfer", "0.0.9@1.1"], ["transfer", "0xa"], ["yield", "0xb"]]);
    expect(m.defi[0]).toMatchObject({ counterparty: expect.any(String), asset: "USDC", usdValue: 1 });
  });

  it("positions is empty", async () => {
    const res = await request(build()).get("/api/positions");
    expect(res.body).toEqual([]);
  });

  it("info lists the testnet account and no secrets", async () => {
    const res = await request(build()).get("/api/info");
    expect(res.status).toBe(200);
    expect(res.body.networks).toEqual([
      {
        env: "testnet",
        account: "0.0.1234",
        ledgerTopic: "0.0.700",
        decisionsTopic: "0.0.701",
        usdcToken: "0.0.429274",
        facilitator: "https://api.testnet.blocky402.com",
        pricePerRequestUsd: 0.003,
      },
    ]);
    expect(res.body.pricePerRequestUsd).toBe(0.003);
    expect(res.body.publicUrl).toBe(cfg.publicUrl);
    expect(res.body.mirrorNode.mainnet).toBe("https://mainnet.mirrornode.hedera.com");
    expect(JSON.stringify(res.body)).not.toContain("11".repeat(32));
  });

  it("api routes are absent without a db", async () => {
    const app = createApp({ cfg, upstream: vi.fn(), payment: stubPayment, onSettled: () => {} });
    expect((await request(app).get("/api/info")).status).toBe(404);
  });
});

describe("cors", () => {
  it("echoes an allowed origin on api, models, llms.txt", async () => {
    const app = build();
    for (const path of ["/api/summary", "/v1/models", "/llms.txt"]) {
      const res = await request(app).get(path).set("Origin", "https://rhizo.reza.dev");
      expect(res.headers["access-control-allow-origin"]).toBe("https://rhizo.reza.dev");
      expect(res.headers.vary).toContain("Origin");
    }
  });

  it("omits the header for a disallowed origin", async () => {
    const res = await request(build()).get("/api/summary").set("Origin", "https://evil.example");
    expect(res.status).toBe(200);
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("answers preflight for an allowed origin", async () => {
    const res = await request(build())
      .options("/api/entries")
      .set("Origin", "http://localhost:5173")
      .set("Access-Control-Request-Method", "GET");
    expect(res.status).toBe(204);
    expect(res.headers["access-control-allow-origin"]).toBe("http://localhost:5173");
    expect(res.headers["access-control-allow-methods"]).toBe("GET, OPTIONS");
  });

  it("does not touch POST /v1/chat/completions", async () => {
    const body = { model: "nvidia/nemotron-3-super-120b", messages: [{ role: "user", content: "hi" }] };
    const res = await request(build()).post("/v1/chat/completions").set("Origin", "https://rhizo.reza.dev").send(body);
    expect(res.status).toBe(402);
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    const pre = await request(build())
      .options("/v1/chat/completions")
      .set("Origin", "https://rhizo.reza.dev")
      .set("Access-Control-Request-Method", "POST");
    expect(pre.headers["access-control-allow-origin"]).toBeUndefined();
  });
});

describe("mirror proxy", () => {
  const cfg2 = loadConfig({ AGENT_PRIVATE_KEY: `0x${"11".repeat(32)}`, ENABLED_NETWORKS: "testnet,mainnet" });
  const app = () => {
    const a = express();
    a.use("/api", dashboardRoutes(cfg2, openDb(":memory:")));
    return a;
  };

  it("forwards topic messages and accounts to the network's mirror node, and caches them", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response('{"messages":[]}', { status: 200 }));
    const a = app();
    const r = await request(a).get("/api/mirror/mainnet/topics/0.0.10976419/messages?limit=8");
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ messages: [] });
    expect(String(fetchMock.mock.calls[0]![0])).toBe("https://mainnet.mirrornode.hedera.com/api/v1/topics/0.0.10976419/messages?order=desc&limit=8");
    await request(a).get("/api/mirror/mainnet/topics/0.0.10976419/messages?limit=8");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await request(a).get("/api/mirror/testnet/accounts/0.0.11716689");
    expect(String(fetchMock.mock.calls[1]![0])).toBe("https://testnet.mirrornode.hedera.com/api/v1/accounts/0.0.11716689?transactions=false");
    fetchMock.mockRestore();
  });

  it("refuses other ids and maps mirror errors to 502", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("no", { status: 403 }));
    const a = app();
    expect((await request(a).get("/api/mirror/mainnet/accounts/0x1234")).status).toBe(400);
    expect((await request(a).get("/api/mirror/mainnet/accounts/0.0.5")).status).toBe(502);
    fetchMock.mockRestore();
  });
});
