import request from "supertest";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { createApp } from "../../src/gateway/app.js";
import { buildLlmsTxt } from "../../src/gateway/llms.js";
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

  it("documents the speech route with per-1k-character prices, on mainnet only", async () => {
    const mainnet = loadConfig({ AGENT_PRIVATE_KEY: `0x${"11".repeat(32)}`, ENABLED_NETWORKS: "mainnet" });
    const text = (await request(createApp({ ...deps, cfg: mainnet })).get("/llms.txt")).text;
    expect(text).toContain("Speech: POST http://localhost:3000/v1/audio/speech");
    expect(text).toContain("openai.audio.speech.create");
    expect(text).toContain("- elevenlabs/flash-v2.5: $0.0492 per 1000 characters, at least $0.005; up to 40000 characters; voices sarah, george");
    expect(text).toContain("- hexgrad/kokoro-82m: $0.008 per 1000 characters, at least $0.008; up to 5000 characters; no voice choice; response_format wav (LibertAI)");
    expect((await request(app).get("/llms.txt")).text).not.toContain("audio/speech");
  });
});

describe("GET /.well-known/agent.json", () => {
  const full = loadConfig({
    AGENT_PRIVATE_KEY: `0x${"11".repeat(32)}`,
    PUBLIC_URL: "https://rhizo.example.org",
    ENABLED_NETWORKS: "testnet,mainnet",
    HEDERA_TESTNET_ACCOUNT: "0.0.1234",
    HEDERA_MAINNET_ACCOUNT: "0.0.5678",
    HCS_MAINNET_LEDGER_TOPIC: "0.0.111",
    HCS_MAINNET_DECISIONS_TOPIC: "0.0.222",
    AGENT_UAID: "uaid:aid:abc;uid=0;nativeId=hedera:mainnet:0.0.5678",
    AGENT_ERC8004_ID: "617",
  });

  it("llms.txt describes the agent, its HCS topics and identities", () => {
    const text = buildLlmsTxt(full);
    expect(text).toContain("Web app: https://rhizo.reza.dev");
    expect(text).toContain("- HCS on mainnet: ledger topic 0.0.111");
    expect(text).toContain(`- HCS-14 UAID on the HOL registry: ${full.agentUaid}`);
    expect(text).toContain("- ERC-8004: agent 617 in the IdentityRegistry on Hedera testnet");
  });

  it("describes endpoints, payment, accounts, topics and the UAID", async () => {
    const res = await request(createApp({ ...deps, cfg: full })).get("/.well-known/agent.json");
    expect(res.status).toBe(200);
    expect(res.body.uaid).toBe(full.agentUaid);
    expect(res.body.erc8004).toEqual({ registry: "eip155:296:0x8004A818BFB912233c491871b3d84c89A494BD9e", agentId: 617 });
    expect(res.body.endpoints.openai.baseUrl).toBe("https://rhizo.example.org/v1");
    expect(res.body.endpoints.llms).toBe("https://rhizo.example.org/llms.txt");
    expect(res.body.hedera).toEqual({ testnet: { account: "0.0.1234" }, mainnet: { account: "0.0.5678" } });
    expect(res.body.hcs).toEqual({ mainnet: { ledgerTopic: "0.0.111", decisionsTopic: "0.0.222" } });
    expect(res.body.payment.networks).toHaveLength(2);
    expect(res.body.payment.networks[1]).toMatchObject({
      network: "hedera:mainnet",
      payTo: "0.0.5678",
      facilitator: "https://api.blocky402.com",
      assets: [{ symbol: "USDC", id: "0.0.456858" }, { symbol: "HBAR", id: "0.0.0" }],
    });
  });

  it("omits the UAID until configured and is linked from llms.txt", async () => {
    expect((await request(app).get("/.well-known/agent.json")).body).not.toHaveProperty("uaid");
    expect((await request(app).get("/llms.txt")).text).toContain("https://rhizo.example.org/.well-known/agent.json");
  });
});

describe("llms.txt compute credits", () => {
  it("documents compute credits on mainnet only", () => {
    const mainnet = loadConfig({ AGENT_PRIVATE_KEY: `0x${"11".repeat(32)}`, PUBLIC_URL: "https://rhizo.example.org", ENABLED_NETWORKS: "mainnet" });
    const text = buildLlmsTxt(mainnet);
    expect(text).toContain("## Compute credits");
    expect(text).toContain("POST https://rhizo.example.org/compute/credits");
    expect(text).toContain("from 0.005 to 5");
    expect(buildLlmsTxt(cfg)).not.toContain("## Compute credits");
  });
});
