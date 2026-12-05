import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import { createApp } from "../../src/gateway/app.js";
import { computeRoutes } from "../../src/compute/routes.js";

const ADDR = "0x" + "ab".repeat(20);
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

function build(fetchFn: typeof fetch, perMinute?: number, timeoutMs?: number) {
  const app = express();
  app.use("/compute", computeRoutes({ apiBase: "https://aleph.test", fetchFn, perMinute, timeoutMs }));
  return app;
}

const ok = vi.fn(async (url: string | URL | Request) =>
  String(url).includes("/balance") ? json({ credit_balance: 5_000_000 }) : json({ summary: { total_cost_credit: 100 } }),
) as unknown as typeof fetch;

describe("GET /compute/balance", () => {
  it("returns balance, hourly cost and runway", async () => {
    const res = await request(build(ok)).get(`/compute/balance?address=${ADDR}`).expect(200);
    expect(res.body).toEqual({ address: ADDR, credits: 5_000_000, usd: 5, costPerHourUsd: 0.36, runwayDays: 5_000_000 / (360_000 * 24) });
  });

  it("rejects a missing or malformed address", async () => {
    const app = build(ok);
    await request(app).get("/compute/balance").expect(400);
    const res = await request(app).get("/compute/balance?address=0x123").expect(400);
    expect(res.body.error).toMatch(/address/);
  });

  it("rejects a Hedera long-zero address without calling Aleph", async () => {
    const fetchFn = vi.fn(ok);
    const res = await request(build(fetchFn as unknown as typeof fetch)).get(`/compute/balance?address=0x${"00".repeat(12)}00000000000a1b2c`).expect(400);
    expect(res.body.error).toMatch(/long-zero/);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("answers 502 when Aleph fails", async () => {
    const down = vi.fn(async () => json({}, 500)) as unknown as typeof fetch;
    const res = await request(build(down)).get(`/compute/balance?address=${ADDR}`).expect(502);
    expect(res.body.error).toBeTruthy();
  });

  it("answers 429 past the per-IP limit", async () => {
    const app = build(ok, 30);
    for (let i = 0; i < 30; i++) await request(app).get(`/compute/balance?address=${ADDR}`).expect(200);
    await request(app).get(`/compute/balance?address=${ADDR}`).expect(429);
  });

  it("answers 502 when Aleph stalls past the timeout", async () => {
    const stall = vi.fn((_url: unknown, init?: RequestInit) =>
      new Promise<Response>((_res, rej) => init?.signal?.addEventListener("abort", () => rej(init.signal!.reason))),
    ) as unknown as typeof fetch;
    await request(build(stall, 30, 50)).get(`/compute/balance?address=${ADDR}`).expect(502);
  });

  it("sets CORS on GET /compute/balance for an allowed origin only", async () => {
    const cfg = loadConfig({
      AGENT_PRIVATE_KEY: `0x${"11".repeat(32)}`,
      ENABLED_NETWORKS: "mainnet",
      HEDERA_MAINNET_ACCOUNT: "0.0.5678",
      CORS_ORIGINS: "https://rhizo.reza.dev",
    });
    const app = createApp({ cfg, upstream: vi.fn(), payment: (_q, _s, n) => n(), onSettled: vi.fn(), fetchAleph: ok });
    const q = `/compute/balance?address=${ADDR}`;
    const a = await request(app).get(q).set("Origin", "https://rhizo.reza.dev").expect(200);
    expect(a.headers["access-control-allow-origin"]).toBe("https://rhizo.reza.dev");
    const b = await request(app).get(q).set("Origin", "https://evil.test").expect(200);
    expect(b.headers["access-control-allow-origin"]).toBeUndefined();
  });
});
