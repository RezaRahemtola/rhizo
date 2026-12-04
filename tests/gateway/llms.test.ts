import request from "supertest";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { createApp } from "../../src/gateway/app.js";
import { MODELS } from "../../src/gateway/models.js";

const cfg = loadConfig({
  AGENT_PRIVATE_KEY: `0x${"11".repeat(32)}`,
  PUBLIC_URL: "https://rhizo.example.org",
});
const app = createApp({
  cfg,
  upstream: async () => ({ status: 200, json: {} }),
  payment: (_req, _res, next) => next(),
  onSettled: () => {},
});

describe("GET /llms.txt", () => {
  it("serves plain text built from config and models", async () => {
    const res = await request(app).get("/llms.txt");
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("text/plain");
    expect(res.text).toContain("x402");
    expect(res.text).toContain("/v1/models");
    expect(res.text).toContain("https://rhizo.example.org/v1");
    expect(res.text).toContain("BlockRun");
    expect(res.text).toContain("0.0.429274");
    for (const m of MODELS.filter((m) => m.networks.includes("testnet"))) expect(res.text).toContain(m.id);
    for (const m of MODELS.filter((m) => !m.networks.includes("testnet"))) expect(res.text).not.toContain(m.id);
    expect(res.text).toContain("Capabilities: text input, image input, tools, reasoning");
  });
});
