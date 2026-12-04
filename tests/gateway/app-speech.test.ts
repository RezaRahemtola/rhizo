import { randomUUID } from "node:crypto";
import { encodePaymentSignatureHeader } from "@x402/core/http";
import type { RequestHandler } from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import type { SaleFinal } from "../../src/db/sales.js";
import { createApp, REFUND_AMOUNT_HEADER, type SaleHooks } from "../../src/gateway/app.js";
import { MODELS, SPEECH_MODELS } from "../../src/gateway/models.js";
import { maxUpstreamFor, priceAtomic } from "../../src/gateway/pricing.js";
import { createQuoter, type QuoterDeps } from "../../src/gateway/quote.js";
import type { UpstreamFn } from "../../src/gateway/upstream.js";
import { rememberUpfrontSettlement } from "../../src/gateway/x402.js";

const cfg = loadConfig({
  AGENT_PRIVATE_KEY: `0x${"11".repeat(32)}`,
  ENABLED_NETWORKS: "testnet,mainnet",
  HEDERA_TESTNET_ACCOUNT: "0.0.1234",
  HEDERA_MAINNET_ACCOUNT: "0.0.5678",
});

beforeAll(() => void MODELS.push(...SPEECH_MODELS));
afterAll(() => void MODELS.splice(MODELS.length - SPEECH_MODELS.length));

// Flash v2.5, 1000 characters: upstream 41000; price = max(49200, 44000).
const COST = 41000n;
const PRICE = 49200n;
const flash = { model: "elevenlabs/flash-v2.5", input: "a".repeat(1000), voice: "george" };
const MP3 = Buffer.from([0x49, 0x44, 0x33, 0x04, 0x00, 0xff, 0xfb]);
const exact = (atomic: bigint, tx?: string) => ({ scheme: "exact" as const, authorizedAtomic: atomic, settledAtomic: atomic, transaction: tx, payTo: "0xbr" });

function paidHeader(amount: bigint): string {
  const payload = { transaction: randomUUID() };
  rememberUpfrontSettlement(payload, { network: "mainnet", payer: "0.0.77", txId: "0.0.77@5.6", amountAtomic: amount });
  return encodePaymentSignatureHeader({ x402Version: 2, accepted: { network: "hedera:mainnet", amount: amount.toString() }, payload } as never);
}

const passThrough: RequestHandler = (_req, _res, next) => next();

function build(upstream: UpstreamFn, opts: { probe?: QuoterDeps["probe"]; fetchAudio?: typeof fetch } = {}) {
  const sales = { begin: vi.fn<SaleHooks["begin"]>(() => 42), finalize: vi.fn<(id: number, f: SaleFinal) => void>() };
  const sendRefund = vi.fn(async () => "0.0.5678@9.9");
  const payment = vi.fn(passThrough);
  const quote = createQuoter({ probe: opts.probe ?? (async () => COST) });
  const app = createApp({ cfg, upstream, payment, onSettled: vi.fn(), quote, sales, sendRefund, fetchAudio: opts.fetchAudio });
  return { app, payment, sales, sendRefund };
}

const binary = (req: request.Test) =>
  req.buffer(true).parse((res, cb) => {
    const chunks: Buffer[] = [];
    res.on("data", (c: Buffer) => chunks.push(c));
    res.on("end", () => cb(null, Buffer.concat(chunks)));
  });

const post = (app: ReturnType<typeof build>["app"], body: object, amount = PRICE) =>
  binary(request(app).post("/v1/audio/speech").set("payment-signature", paidHeader(amount)).send(body));

afterEach(() => vi.restoreAllMocks());

describe("POST /v1/audio/speech", () => {
  it("prices price(upstream quote), passes binary audio through and keeps the payment on success", async () => {
    const probe = vi.fn<QuoterDeps["probe"]>(async () => COST);
    const upstream = vi.fn<UpstreamFn>(async () => ({ status: 200, json: undefined, audio: { bytes: MP3, contentType: "audio/mpeg" }, payment: exact(COST, "0xbase") }));
    const { app, sales, sendRefund } = build(upstream, { probe });
    expect(priceAtomic(COST)).toBe(PRICE);
    const res = await post(app, flash).expect(200);
    expect(res.headers["content-type"]).toBe("audio/mpeg");
    expect(Buffer.compare(res.body, MP3)).toBe(0);
    const [model, body, opts] = upstream.mock.calls[0]!;
    expect(model.id).toBe("elevenlabs/flash-v2.5");
    expect(body).toEqual({ ...flash, response_format: "mp3" });
    expect(probe.mock.calls[0]![1]).toEqual(body);
    expect(opts.maxPaymentAtomic).toBe(maxUpstreamFor(PRICE));
    expect(opts.timeoutMs).toBe(180_000);
    expect(sales.begin.mock.calls[0]![0]).toMatchObject({ paidAtomic: PRICE, model: "elevenlabs/flash-v2.5", provider: "blockrun" });
    expect(sales.finalize).toHaveBeenCalledWith(42, { upstreamCostAtomic: COST, upstreamTx: "0xbase", refundAtomic: 0n, refundTx: undefined, owed: false, upstreamScheme: "exact", upstreamPayTo: "0xbr" });
    expect(sendRefund).not.toHaveBeenCalled();
  });

  it("downloads the audio of a URL answer and labels it by format when the host does not", async () => {
    const fetchAudio = vi.fn(async () => new Response(MP3, { headers: { "content-type": "application/octet-stream" } })) as unknown as typeof fetch;
    const json = { url: "https://blockrun.ai/api/media/a.wav", format: "wav", characters: 1000 };
    const { app } = build(async () => ({ status: 200, json, payment: exact(COST) }), { fetchAudio });
    const res = await post(app, { ...flash, response_format: "wav" }).expect(200);
    expect(res.headers["content-type"]).toBe("audio/wav");
    expect(Buffer.compare(res.body, MP3)).toBe(0);
    expect(vi.mocked(fetchAudio).mock.calls[0]![0]).toBe(json.url);
  });

  it("charges the billed call and hands over the URL when the download fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const fetchAudio = vi.fn(async () => new Response("gone", { status: 404 })) as unknown as typeof fetch;
    const { app, sales } = build(async () => ({ status: 200, json: { url: "https://blockrun.ai/a.mp3" }, payment: exact(COST, "0xb") }), { fetchAudio });
    const res = await request(app).post("/v1/audio/speech").set("payment-signature", paidHeader(PRICE)).send(flash);
    expect(res.status).toBe(502);
    expect(res.body.error.message).toContain("https://blockrun.ai/a.mp3");
    expect(sales.finalize.mock.calls[0]![1]).toMatchObject({ upstreamCostAtomic: COST, refundAtomic: 0n });
  });

  it("charges price(cost) when the upstream billed but returned no audio", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { app, sales } = build(async () => ({ status: 200, json: { format: "mp3" }, payment: exact(COST, "0xb") }));
    const res = await request(app).post("/v1/audio/speech").set("payment-signature", paidHeader(PRICE)).send(flash);
    expect(res.status).toBe(502);
    expect(res.body.error.message).toBe("upstream returned no audio");
    expect(sales.finalize.mock.calls[0]![1]).toMatchObject({ upstreamCostAtomic: COST, refundAtomic: 0n });
  });

  it("refunds minus the fixed fee when the upstream fails without billing", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { app, sendRefund } = build(async () => ({ status: 500, json: { error: "boom" }, payment: { scheme: "exact", authorizedAtomic: COST, payTo: "0xbr" } }));
    const res = await request(app).post("/v1/audio/speech").set("payment-signature", paidHeader(PRICE)).send(flash);
    expect(res.status).toBe(502);
    expect(sendRefund).toHaveBeenCalledWith("mainnet", "0.0.77", PRICE - 3000n);
    expect(res.headers[REFUND_AMOUNT_HEADER.toLowerCase()]).toBe(String(PRICE - 3000n));
  });

  it("refuses other kinds' models, bad parameters and speech models elsewhere, before payment", async () => {
    const upstream = vi.fn<UpstreamFn>();
    const probe = vi.fn<QuoterDeps["probe"]>(async () => COST);
    const { app, payment } = build(upstream, { probe });
    const chat = await request(app).post("/v1/audio/speech").send({ model: "anthropic/claude-haiku-4.5", input: "x" });
    expect(chat.status).toBe(400);
    expect(chat.body.error.message).toContain("chat model");
    const image = await request(app).post("/v1/audio/speech").send({ model: "zai/cogview-4", input: "x" });
    expect(image.body.error.message).toContain("image model");
    const onChat = await request(app).post("/v1/chat/completions").send({ model: "elevenlabs/flash-v2.5", messages: [{ role: "user", content: "x" }] });
    expect(onChat.status).toBe(400);
    expect(onChat.body.error.message).toContain("speech model, use POST /v1/audio/speech");
    const onImages = await request(app).post("/v1/images/generations").send({ model: "elevenlabs/flash-v2.5", prompt: "x" });
    expect(onImages.status).toBe(400);
    expect(onImages.body.error.message).toContain("speech model");
    for (const bad of [
      { model: "x/y", input: "x" },
      { ...flash, input: "a".repeat(40001) },
      { model: "elevenlabs/v3", input: "a".repeat(5001) },
      { ...flash, voice: "nobody" },
      { ...flash, response_format: "aac" },
      { ...flash, speed: 0.5 },
    ]) {
      expect((await request(app).post("/v1/audio/speech").send(bad)).status).toBe(400);
    }
    expect(payment).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
    expect(upstream).not.toHaveBeenCalled();
  });
});

describe("GET /v1/models with speech models", () => {
  it("lists enabled speech models with audio output and a price per 1k characters", async () => {
    const { app } = build(vi.fn<UpstreamFn>());
    const res = await request(app).get("/v1/models").expect(200);
    const m = res.body.data.find((x: any) => x.id === "elevenlabs/flash-v2.5");
    expect(m.architecture.output_modalities).toEqual(["audio"]);
    expect(m.pricing.per_1k_chars).toBe("0.0492");
    expect(m.rhizo.kind).toBe("speech");
  });
});
