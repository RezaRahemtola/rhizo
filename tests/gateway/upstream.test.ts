import { describe, expect, it, vi } from "vitest";
import { BASE_NETWORK, BASE_USDC, PriceCeilingError } from "../../src/base/x402client.js";
import { MODELS, SPEECH_MODELS } from "../../src/gateway/models.js";
import { callUpstream, probeUpstreamPrice, retryAfterSeconds, upstreamRequest } from "../../src/gateway/upstream.js";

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

describe("image models upstream", () => {
  const cogview = MODELS.find((m) => m.id === "zai/cogview-4")!;
  const zimage = MODELS.find((m) => m.id === "alibaba/z-image-turbo")!;
  const img = { model: cogview.id, prompt: "an apple", n: 2, size: "512x512", response_format: "b64_json" as const };
  const payCfg = { ...cfg, agentKey: `0x${"11".repeat(32)}` as `0x${string}`, baseRpcUrl: "http://127.0.0.1:1" };
  const offer = (scheme: string, amount: string) =>
    accept(scheme, amount, { payTo: "0x000000000000000000000000000000000000dEaD", extra: { name: "USD Coin", version: "2", facilitatorAddress: "0x000000000000000000000000000000000000dEaD" } });
  const settleHeader = (tx: string) => ({ "PAYMENT-RESPONSE": Buffer.from(JSON.stringify({ success: true, transaction: tx, network: BASE_NETWORK, payer: "0x0" })).toString("base64") });

  it("posts to the images route without response_format, and without size for LibertAI", () => {
    expect(upstreamRequest(cfg, cogview, img)).toEqual({
      url: "https://br.test/api/v1/images/generations",
      body: JSON.stringify({ model: "zai/cogview-4", prompt: "an apple", n: 2, size: "512x512" }),
    });
    expect(upstreamRequest(cfg, zimage, { ...img, model: zimage.id, size: "1024x1024" })).toEqual({
      url: "https://lt.test/v1/images/generations",
      body: JSON.stringify({ model: "z-image-turbo", prompt: "an apple", n: 2 }),
    });
  });

  it("probes the exact amount only, ignoring upto", async () => {
    const fetchImpl = vi.fn(async () => reply402([offer("upto", "100"), offer("exact", "31000")]));
    expect(await probeUpstreamPrice(cfg, cogview, img, fetchImpl as unknown as typeof fetch)).toBe(31000n);
  });

  function asyncJob(polls: Array<() => Response>) {
    const seen: Array<{ url: string; sig: string | null }> = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const r = new Request(input, init);
      const sig = r.headers.get("PAYMENT-SIGNATURE");
      seen.push({ url: r.url, sig });
      if (r.method === "POST" && !sig) return reply402([offer("exact", "31000")]);
      if (r.method === "POST") return Response.json({ id: "j1", status: "queued", model: "zai/cogview-4", poll_url: "/api/v1/images/generations/j1" }, { status: 202 });
      return polls.shift()!();
    });
    return { fetchImpl: fetchImpl as unknown as typeof fetch, seen };
  }

  it("polls a 202 job with the POST's payment header and reports the settlement of the completed job", async () => {
    const done = { id: "j1", status: "completed", model: "zai/cogview-4", data: [{ url: "https://br.test/a.jpg" }, { url: "https://br.test/b.jpg" }] };
    const up = asyncJob([
      () => Response.json({ status: "in_progress" }, { status: 202 }),
      () => new Response("busy", { status: 503 }),
      () => Response.json(done, { headers: settleHeader("0xjob") }),
    ]);
    const out = await callUpstream(payCfg, cogview, img, { timeoutMs: 5000, maxPaymentAtomic: 40000n, fetchImpl: up.fetchImpl, pollMs: 1 });
    expect(out.status).toBe(200);
    expect(out.json).toEqual(done);
    expect(out.payment).toMatchObject({ scheme: "exact", authorizedAtomic: 31000n, settledAtomic: 31000n, transaction: "0xjob" });
    const polls = up.seen.slice(2);
    expect(polls.map((p) => p.url)).toEqual(Array(3).fill("https://br.test/api/v1/images/generations/j1"));
    expect(new Set(polls.map((p) => p.sig))).toEqual(new Set([up.seen[1]!.sig]));
  });

  it("reports an explicitly failed job as an unbilled failure", async () => {
    const up = asyncJob([() => Response.json({ status: "failed", error: "nsfw" })]);
    const out = await callUpstream(payCfg, cogview, img, { timeoutMs: 5000, maxPaymentAtomic: 40000n, fetchImpl: up.fetchImpl, pollMs: 1 });
    expect(out.status).toBe(502);
    expect(out.payment?.settledAtomic).toBeUndefined();
  });

  it("throws with the signed payment when the job's outcome is unknown", async () => {
    const up = asyncJob([() => new Response("{}", { status: 403 })]);
    const err = await callUpstream(payCfg, cogview, img, { timeoutMs: 5000, maxPaymentAtomic: 40000n, fetchImpl: up.fetchImpl, pollMs: 1 }).catch((e) => e);
    expect(err.signedPayment).toMatchObject({ scheme: "exact", authorizedAtomic: 31000n });
  });

  it("throws a timeout with the signed payment when the job outlives the deadline", async () => {
    const up = asyncJob(Array.from({ length: 1000 }, () => () => Response.json({ status: "in_progress" }, { status: 202 })));
    const err = await callUpstream(payCfg, cogview, img, { timeoutMs: 200, maxPaymentAtomic: 40000n, fetchImpl: up.fetchImpl, pollMs: 20 }).catch((e) => e);
    expect(err.name).toBe("TimeoutError");
    expect(err.signedPayment?.authorizedAtomic).toBe(31000n);
  });
});

describe("speech models upstream", () => {
  const flash = SPEECH_MODELS.find((m) => m.id === "elevenlabs/flash-v2.5")!;
  const kokoro = SPEECH_MODELS.find((m) => m.id === "hexgrad/kokoro-82m")!;
  const speech = { model: flash.id, input: "Hello from Rhizo.", response_format: "mp3" as const, voice: "sarah" };
  const payCfg = { ...cfg, agentKey: `0x${"11".repeat(32)}` as `0x${string}`, baseRpcUrl: "http://127.0.0.1:1" };
  const offer = (amount: string) =>
    accept("exact", amount, { payTo: "0x000000000000000000000000000000000000dEaD", extra: { name: "USD Coin", version: "2" } });
  const settle = { "PAYMENT-RESPONSE": Buffer.from(JSON.stringify({ success: true, transaction: "0xtts", network: BASE_NETWORK, payer: "0x0" })).toString("base64") };

  function paid(answer: () => Response) {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const r = new Request(input, init);
      return r.headers.get("PAYMENT-SIGNATURE") ? answer() : reply402([offer("5000")]);
    });
    return fetchImpl as unknown as typeof fetch;
  }

  it("posts the OpenAI speech body to the speech route with the upstream id", () => {
    expect(upstreamRequest(cfg, flash, speech)).toEqual({
      url: "https://br.test/api/v1/audio/speech",
      body: JSON.stringify({ ...speech, model: "elevenlabs/flash-v2.5" }),
    });
    const k = { model: kokoro.id, input: "hi", response_format: "wav" as const };
    expect(upstreamRequest(cfg, kokoro, k)).toEqual({ url: "https://lt.test/v1/audio/speech", body: JSON.stringify({ ...k, model: "kokoro-82m" }) });
  });

  it("returns binary audio as bytes with its content type", async () => {
    const wav = Buffer.from("RIFF....WAVE");
    const fetchImpl = paid(() => new Response(wav, { headers: { "content-type": "audio/wav", ...settle } }));
    const out = await callUpstream(payCfg, kokoro, { model: kokoro.id, input: "hi", response_format: "wav" }, { timeoutMs: 5000, maxPaymentAtomic: 6000n, fetchImpl });
    expect(out.status).toBe(200);
    expect(out.json).toBeUndefined();
    expect(Buffer.from(out.audio!.bytes).toString()).toBe("RIFF....WAVE");
    expect(out.audio!.contentType).toBe("audio/wav");
    expect(out.payment).toMatchObject({ scheme: "exact", authorizedAtomic: 5000n, settledAtomic: 5000n, transaction: "0xtts" });
  });

  it("parses a JSON answer", async () => {
    const json = { url: "https://br.test/a.mp3", format: "mp3", characters: 17 };
    const out = await callUpstream(payCfg, flash, speech, { timeoutMs: 5000, maxPaymentAtomic: 6000n, fetchImpl: paid(() => Response.json(json, { headers: settle })) });
    expect(out.json).toEqual(json);
    expect(out.audio).toBeUndefined();
  });
});

describe("Retry-After", () => {
  const nemotron = MODELS.find((m) => m.id === "nvidia/nemotron-3-super-120b")!;
  const call = (res: Response) => callUpstream(cfg as never, nemotron, { model: nemotron.id, messages: [] }, { timeoutMs: 5000, fetchImpl: (async () => res) as never });

  it("is reported on a free model's 429", async () => {
    const out = await call(Response.json({ error: { message: "Free model capacity exhausted" } }, { status: 429, headers: { "Retry-After": "30" } }));
    expect(out).toMatchObject({ status: 429, retryAfterSec: 30 });
  });

  it("is absent without the header or on other statuses", async () => {
    expect((await call(Response.json({}, { status: 429 }))).retryAfterSec).toBeUndefined();
    expect((await call(Response.json({}, { status: 500, headers: { "Retry-After": "5" } }))).retryAfterSec).toBeUndefined();
  });

  it("parses seconds and HTTP dates", () => {
    expect(retryAfterSeconds("12")).toBe(12);
    expect(retryAfterSeconds("Thu, 01 Jan 1970 00:00:20 GMT", 10_000)).toBe(10);
    expect(retryAfterSeconds("soon")).toBeUndefined();
    expect(retryAfterSeconds(null)).toBeUndefined();
  });
});
