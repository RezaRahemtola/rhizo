import request from "supertest";
import type { RequestHandler } from "express";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import { openDb, type Db } from "../../src/db/index.js";
import { insertDecision } from "../../src/db/decisions.js";
import { insertEntry, setHcsSeq } from "../../src/db/ledger.js";
import { createApp } from "../../src/gateway/app.js";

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
      revenueUsd: 0.002,
      costsUsd: 0,
      agentInferenceUsd: 0,
      tradingPnlUsd: 0,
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
