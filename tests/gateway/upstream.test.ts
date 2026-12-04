import { describe, expect, it, vi } from "vitest";
import { BASE_NETWORK, BASE_USDC, PriceCeilingError } from "../../src/base/x402client.js";
import { MODELS } from "../../src/gateway/models.js";
import { callUpstream, probeUpstreamPrice, upstreamRequest } from "../../src/gateway/upstream.js";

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
  it("prefers the upto amount on Base USDC over exact", async () => {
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

  it("reads the exact amount when no upto is offered on Base USDC", async () => {
    const fetchImpl = vi.fn(async () =>
      reply402([accept("upto", "1000", { network: "eip155:1" }), accept("exact", "2010"), accept("upto", "900", { asset: "0x2" })]),
    );
    expect(await probeUpstreamPrice(cfg, haiku, body, fetchImpl as unknown as typeof fetch)).toBe(2010n);
  });

  it("rejects a 402 without upto or exact on Base USDC", async () => {
    const f = (accepts: unknown[]) => vi.fn(async () => reply402(accepts)) as unknown as typeof fetch;
    await expect(probeUpstreamPrice(cfg, glm, body, f([accept("permit", "5000")]))).rejects.toThrow();
    await expect(probeUpstreamPrice(cfg, glm, body, f([accept("exact", "5000", { network: "eip155:1" })]))).rejects.toThrow();
    await expect(probeUpstreamPrice(cfg, glm, body, f([accept("upto", "5000", { asset: "0x2" })]))).rejects.toThrow();
  });

  it("rejects a non-402 answer", async () => {
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 400 }));
    await expect(probeUpstreamPrice(cfg, glm, body, fetchImpl as unknown as typeof fetch)).rejects.toThrow(/400/);
  });
});

describe("callUpstream (metered)", () => {
  const gpt = MODELS.find((m) => m.id === "openai/gpt-6.2-sol")!;
  const payCfg = { ...cfg, agentKey: `0x${"11".repeat(32)}` as `0x${string}`, baseRpcUrl: "http://127.0.0.1:1" };
  const exactOffer = (amount: string) => accept("exact", amount, { payTo: "0x000000000000000000000000000000000000dEaD", extra: { name: "USD Coin", version: "2" } });
  const uptoOffer = (amount: string) =>
    accept("upto", amount, { payTo: "0x000000000000000000000000000000000000dEaD", extra: { name: "USD Coin", version: "2", facilitatorAddress: "0x000000000000000000000000000000000000dEaD" } });

  function upstream(accepts: unknown[]) {
    const bodies: string[] = [];
    const schemes: string[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const r = new Request(input, init);
      bodies.push(await r.text());
      const sig = r.headers.get("PAYMENT-SIGNATURE");
      if (!sig) return reply402(accepts);
      schemes.push(JSON.parse(Buffer.from(sig, "base64").toString()).accepted.scheme);
      const settle = { success: true, transaction: "0xabc", network: BASE_NETWORK, payer: "0x0" };
      return new Response(JSON.stringify({ model: "gpt-6.2-sol", choices: [] }), {
        status: 200,
        headers: { "PAYMENT-RESPONSE": Buffer.from(JSON.stringify(settle)).toString("base64") },
      });
    });
    return { fetchImpl: fetchImpl as unknown as typeof fetch, bodies, schemes };
  }

  it("pays exact when no upto is offered, with the probed body, and reports the settled quote", async () => {
    const up = upstream([exactOffer("2010")]);
    const gptBody = { ...body, model: gpt.id };
    expect(await probeUpstreamPrice(cfg, gpt, gptBody, up.fetchImpl)).toBe(2010n);
    const out = await callUpstream(payCfg, gpt, gptBody, { timeoutMs: 5000, maxPaymentAtomic: 3000n, fetchImpl: up.fetchImpl });
    expect(out.status).toBe(200);
    expect(out.payment).toMatchObject({ scheme: "exact", authorizedAtomic: 2010n, settledAtomic: 2010n, transaction: "0xabc" });
    expect(up.schemes).toEqual(["exact"]);
    expect(new Set(up.bodies).size).toBe(1);
  });

  it("prefers upto when both are offered", async () => {
    const up = upstream([exactOffer("2000"), uptoOffer("2000")]);
    const out = await callUpstream(payCfg, haiku, body, { timeoutMs: 5000, maxPaymentAtomic: 3000n, fetchImpl: up.fetchImpl });
    expect(out.payment?.scheme).toBe("upto");
    expect(up.schemes).toEqual(["upto"]);
  });

  it("refuses an exact quote above the ceiling before signing", async () => {
    const up = upstream([exactOffer("5000")]);
    await expect(callUpstream(payCfg, gpt, body, { timeoutMs: 5000, maxPaymentAtomic: 4999n, fetchImpl: up.fetchImpl })).rejects.toBeInstanceOf(PriceCeilingError);
    expect(up.schemes).toEqual([]);
  });
});
