import { describe, expect, it, vi } from "vitest";
import { BASE_NETWORK, BASE_USDC } from "../../src/base/x402client.js";
import { MODELS } from "../../src/gateway/models.js";
import { probeUpstreamPrice, upstreamRequest } from "../../src/gateway/upstream.js";

const cfg = { blockrunApiBase: "https://br.test/api", libertaiApiBase: "https://lt.test" };
const haiku = MODELS.find((m) => m.id === "anthropic/claude-haiku-4.5")!;
const glm = MODELS.find((m) => m.id === "zai/glm-5.3-flash")!;
const body = { model: glm.id, messages: [{ role: "user", content: "hi" }], max_tokens: 1024 };

const accept = (scheme: string, amount: string, over: Record<string, unknown> = {}) => ({
  scheme,
  network: BASE_NETWORK,
  amount,
  asset: BASE_USDC,
  payTo: "0x1",
  maxTimeoutSeconds: 60,
  extra: {},
  ...over,
});

function reply402(accepts: unknown[], viaHeader = true) {
  const required = { x402Version: 2, resource: { url: "x" }, accepts };
  return new Response(JSON.stringify(required), {
    status: 402,
    headers: viaHeader ? { "PAYMENT-REQUIRED": Buffer.from(JSON.stringify(required)).toString("base64") } : {},
  });
}

describe("upstreamRequest", () => {
  it("targets the model's upstream with its upstream id", () => {
    expect(upstreamRequest(cfg, glm, body)).toEqual({
      url: "https://lt.test/v1/chat/completions",
      body: JSON.stringify({ ...body, model: "glm-5.3-flash" }),
    });
    expect(upstreamRequest(cfg, haiku, body).url).toBe("https://br.test/api/v1/chat/completions");
  });
});

describe("probeUpstreamPrice", () => {
  it("reads the upto amount on Base USDC, ignoring exact", async () => {
    const fetchImpl = vi.fn(async () => reply402([accept("exact", "11257"), accept("upto", "11000")]));
    expect(await probeUpstreamPrice(cfg, haiku, body, fetchImpl as unknown as typeof fetch)).toBe(11000n);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://br.test/api/v1/chat/completions");
    expect(init.body).toBe(upstreamRequest(cfg, haiku, body).body);
  });

  it("reads the body when the header is missing", async () => {
    const fetchImpl = vi.fn(async () => reply402([accept("upto", "5000")], false));
    expect(await probeUpstreamPrice(cfg, glm, body, fetchImpl as unknown as typeof fetch)).toBe(5000n);
  });

  it("rejects a 402 without upto on Base USDC", async () => {
    const f = (accepts: unknown[]) => vi.fn(async () => reply402(accepts)) as unknown as typeof fetch;
    await expect(probeUpstreamPrice(cfg, glm, body, f([accept("exact", "5000")]))).rejects.toThrow();
    await expect(probeUpstreamPrice(cfg, glm, body, f([accept("upto", "5000", { network: "eip155:1" })]))).rejects.toThrow();
    await expect(probeUpstreamPrice(cfg, glm, body, f([accept("upto", "5000", { asset: "0x2" })]))).rejects.toThrow();
  });

  it("rejects a non-402 answer", async () => {
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 400 }));
    await expect(probeUpstreamPrice(cfg, glm, body, fetchImpl as unknown as typeof fetch)).rejects.toThrow(/400/);
  });
});
