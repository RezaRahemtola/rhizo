import request from "supertest";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { createApp } from "../../src/gateway/app.js";
import { MODELS, SPEECH_MODELS } from "../../src/gateway/models.js";

const cfg = loadConfig({
  AGENT_PRIVATE_KEY: `0x${"11".repeat(32)}`,
  PUBLIC_URL: "https://rhizo.example.org",
});
const deps = {
  cfg,
  upstream: async () => ({ status: 200, json: { choices: [{ message: { content: "ok" } }] } }),
  payment: ((_req, _res, next) => next()) as Parameters<typeof createApp>[0]["payment"],
  onSettled: () => {},
};
const app = createApp(deps);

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
    expect(res.text).toContain("USDC 0.0.429274 or HBAR (asset 0.0.0)");
    expect(res.text).toContain('reqs.filter((r) => r.asset === "0.0.0")');
    expect(res.text).toContain("refunded to the paying account in the asset paid");
    for (const m of MODELS.filter((m) => m.networks.includes("testnet"))) expect(res.text).toContain(m.id);
    for (const m of MODELS.filter((m) => !m.networks.includes("testnet"))) expect(res.text).not.toContain(m.id);
    expect(res.text).toContain("Capabilities: text input, image input, tools, reasoning");
  });

  it("says max_tokens-billed models are priced on max_tokens upfront and not refunded", async () => {
    const mainnet = loadConfig({ AGENT_PRIVATE_KEY: `0x${"11".repeat(32)}`, ENABLED_NETWORKS: "mainnet" });
    const text = (await request(createApp({ ...deps, cfg: mainnet })).get("/llms.txt")).text;
    const line = (id: string) => text.split("\n").find((l) => l.startsWith(`- ${id}:`)) ?? "";
    for (const id of ["openai/gpt-6.2-sol", "google/gemini-3.1-pro"]) {
      expect(line(id)).toContain("priced on max_tokens upfront and not refunded (lower max_tokens to pay less)");
    }
    for (const id of ["anthropic/claude-sonnet-5.5", "anthropic/claude-opus-5.5", "anthropic/claude-haiku-4.5"]) {
      expect(line(id)).toContain("metered");
      expect(line(id)).not.toContain("max_tokens");
    }
    expect(text).toContain("Without max_tokens, 4096 is sent");
  });

  it("documents the images route with per-image prices, on mainnet only", async () => {
    const mainnet = loadConfig({ AGENT_PRIVATE_KEY: `0x${"11".repeat(32)}`, ENABLED_NETWORKS: "mainnet" });
    const text = (await request(createApp({ ...deps, cfg: mainnet })).get("/llms.txt")).text;
    expect(text).toContain("Images: POST http://localhost:3000/v1/images/generations");
    expect(text).toContain("openai.images.generate");
    expect(text).toContain("- zai/cogview-4: per image (n=1): 512x512 $0.0192");
    expect(text).toContain("response_format b64_json (LibertAI)");
    expect((await request(app).get("/llms.txt")).text).not.toContain("images/generations");
  });

  describe("with speech models enabled", () => {
    afterEach(() => void MODELS.splice(MODELS.length - SPEECH_MODELS.length));

    it("documents the speech route with per-1k-character prices, on mainnet only", async () => {
      const mainnet = loadConfig({ AGENT_PRIVATE_KEY: `0x${"11".repeat(32)}`, ENABLED_NETWORKS: "mainnet" });
      expect((await request(createApp({ ...deps, cfg: mainnet })).get("/llms.txt")).text).not.toContain("audio/speech");
      MODELS.push(...SPEECH_MODELS);
      const text = (await request(createApp({ ...deps, cfg: mainnet })).get("/llms.txt")).text;
      expect(text).toContain("Speech: POST http://localhost:3000/v1/audio/speech");
      expect(text).toContain("openai.audio.speech.create");
      expect(text).toContain("- elevenlabs/flash-v2.5: $0.0492 per 1000 characters, at least $0.005; up to 40000 characters; voices sarah, george");
      expect(text).toContain("- hexgrad/kokoro-82m: $0.008 per 1000 characters, at least $0.008; up to 5000 characters; no voice choice; response_format wav (LibertAI)");
      expect((await request(app).get("/llms.txt")).text).not.toContain("audio/speech");
    });
  });
});
