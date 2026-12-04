import { randomUUID } from "node:crypto";
import { encodePaymentSignatureHeader } from "@x402/core/http";
import type { RequestHandler } from "express";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import { SaleReplayError, type SaleFinal } from "../../src/db/sales.js";
import { createApp, REFUND_AMOUNT_HEADER, REFUND_TX_HEADER, type SaleHooks } from "../../src/gateway/app.js";
import type { ImageBody } from "../../src/gateway/images.js";
import { maxUpstreamFor, priceAtomic } from "../../src/gateway/pricing.js";
import { createQuoter, type Quote, type QuoterDeps } from "../../src/gateway/quote.js";
import type { UpstreamFn } from "../../src/gateway/upstream.js";
import { rememberUpfrontSettlement } from "../../src/gateway/x402.js";

const cfg = loadConfig({
  AGENT_PRIVATE_KEY: `0x${"11".repeat(32)}`,
  ENABLED_NETWORKS: "testnet,mainnet",
  HEDERA_TESTNET_ACCOUNT: "0.0.1234",
  HEDERA_MAINNET_ACCOUNT: "0.0.5678",
});

// CogView-4, two 512x512 images: upstream 2 * 15000 + 1000 = 31000; price = max(37200, 34000).
const COST = 31000n;
const PRICE = 37200n;
const cogview = { model: "zai/cogview-4", prompt: "an apple", n: 2, size: "512x512" };
const images = { created: 5, data: [{ url: "https://blockrun.test/a.jpg", backed_up: true }, { url: "https://blockrun.test/b.jpg", backed_up: true }] };
const exact = (atomic: bigint, tx?: string) => ({ scheme: "exact" as const, authorizedAtomic: atomic, settledAtomic: atomic, transaction: tx, payTo: "0xbr" });

function paidHeader(amount: bigint): string {
  const payload = { transaction: randomUUID() };
  rememberUpfrontSettlement(payload, { network: "mainnet", payer: "0.0.77", txId: "0.0.77@5.6", amountAtomic: amount });
  return encodePaymentSignatureHeader({ x402Version: 2, accepted: { network: "hedera:mainnet", amount: amount.toString() }, payload } as never);
}

const passThrough: RequestHandler = (_req, _res, next) => next();

function build(upstream: UpstreamFn, opts: { quote?: Quote; begin?: SaleHooks["begin"]; fetchImage?: typeof fetch } = {}) {
  const sales = { begin: vi.fn(opts.begin ?? (() => 42)), finalize: vi.fn<(id: number, f: SaleFinal) => void>() };
  const sendRefund = vi.fn(async () => "0.0.5678@9.9");
  const payment = vi.fn(passThrough);
  const quote = opts.quote ?? createQuoter({ probe: async () => COST });
  const app = createApp({ cfg, upstream, payment, onSettled: vi.fn(), quote, sales, sendRefund, fetchImage: opts.fetchImage });
  return { app, payment, sales, sendRefund };
}

const post = (app: ReturnType<typeof build>["app"], body: object, amount = PRICE) =>
  request(app).post("/v1/images/generations").set("payment-signature", paidHeader(amount)).send(body);

afterEach(() => vi.restoreAllMocks());

describe("POST /v1/images/generations", () => {
  it("prices price(upstream quote), caps the upstream at the payment and keeps it all on success", async () => {
    const probe = vi.fn<QuoterDeps["probe"]>(async () => COST);
    const upstream = vi.fn<UpstreamFn>(async () => ({ status: 200, json: images, payment: exact(COST, "0xbase") }));
    const { app, sales, sendRefund } = build(upstream, { quote: createQuoter({ probe }) });
    expect(priceAtomic(COST)).toBe(PRICE);
    const res = await post(app, cogview).expect(200);
    expect(res.body).toEqual({ created: 5, data: [{ url: "https://blockrun.test/a.jpg" }, { url: "https://blockrun.test/b.jpg" }] });
    const [model, body, opts] = upstream.mock.calls[0]!;
    expect(model.id).toBe("zai/cogview-4");
    expect(body).toEqual({ ...cogview, response_format: "url" } satisfies ImageBody);
    expect(probe.mock.calls[0]![1]).toEqual(body);
    expect(opts.maxPaymentAtomic).toBe(maxUpstreamFor(PRICE));
    expect(opts.maxPaymentAtomic! >= COST).toBe(true);
    expect(opts.timeoutMs).toBe(300_000);
    expect(sales.begin.mock.calls[0]![0]).toMatchObject({ paidAtomic: PRICE, model: "zai/cogview-4", provider: "blockrun" });
    expect(sales.finalize).toHaveBeenCalledWith(42, { upstreamCostAtomic: COST, upstreamTx: "0xbase", refundAtomic: 0n, refundTx: undefined, owed: false, upstreamScheme: "exact", upstreamPayTo: "0xbr" });
    expect(sendRefund).not.toHaveBeenCalled();
  });

  it("returns b64_json fetched from the upstream url when asked", async () => {
    const fetchImage = vi.fn(async () => new Response(Buffer.from("img"))) as unknown as typeof fetch;
    const { app } = build(async () => ({ status: 200, json: images, payment: exact(COST) }), { fetchImage });
    const res = await post(app, { ...cogview, response_format: "b64_json" }).expect(200);
    expect(res.body.data).toEqual([{ b64_json: Buffer.from("img").toString("base64") }, { b64_json: Buffer.from("img").toString("base64") }]);
  });

  it("refuses chat models here and image models on the chat route, before payment", async () => {
    const upstream = vi.fn<UpstreamFn>();
    const { app, payment } = build(upstream);
    const a = await request(app).post("/v1/images/generations").send({ model: "anthropic/claude-haiku-4.5", prompt: "x" });
    expect(a.status).toBe(400);
    expect(a.body.error.message).toContain("chat model");
    const b = await request(app).post("/v1/chat/completions").send({ model: "zai/cogview-4", messages: [{ role: "user", content: "x" }] });
    expect(b.status).toBe(400);
    expect(b.body.error.message).toContain("image model");
    for (const bad of [{ model: "x/y", prompt: "x" }, { ...cogview, n: 9 }, { ...cogview, quality: "hd" }, { ...cogview, size: "1x1" }]) {
      expect((await request(app).post("/v1/images/generations").send(bad)).status).toBe(400);
    }
    expect(payment).not.toHaveBeenCalled();
    expect(upstream).not.toHaveBeenCalled();
  });

  it("refunds minus the fixed fee when the upstream fails without billing", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { app, sales, sendRefund } = build(async () => ({ status: 502, json: { status: "failed" }, payment: { scheme: "exact", authorizedAtomic: COST, payTo: "0xbr" } }));
    const res = await post(app, cogview);
    expect(res.status).toBe(502);
    expect(sendRefund).toHaveBeenCalledWith("mainnet", "0.0.77", PRICE - 3000n);
    expect(sales.finalize.mock.calls[0]![1]).toMatchObject({ upstreamCostAtomic: 0n, refundAtomic: PRICE - 3000n });
    expect(res.headers[REFUND_TX_HEADER.toLowerCase()]).toBe("0.0.5678@9.9");
    expect(res.headers[REFUND_AMOUNT_HEADER.toLowerCase()]).toBe(String(PRICE - 3000n));
  });

  it("charges price(cost) when the upstream billed but returned no usable image", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { app, sales } = build(async () => ({ status: 200, json: { data: [{ url: "https://blockrun.test/a.jpg" }] }, payment: exact(COST, "0xb") }));
    const res = await post(app, cogview);
    expect(res.status).toBe(502);
    expect(res.body.error.message).toBe("upstream returned no image");
    expect(sales.finalize.mock.calls[0]![1]).toMatchObject({ upstreamCostAtomic: COST, refundAtomic: 0n });
  });

  it("charges price(authorization) when the job times out after signing", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { app, sales } = build(async () => {
      throw Object.assign(new DOMException("timed out", "TimeoutError"), { signedPayment: { scheme: "exact", authorizedAtomic: COST, payTo: "0xbr" } });
    });
    const res = await post(app, cogview);
    expect(res.status).toBe(504);
    expect(sales.finalize.mock.calls[0]![1]).toMatchObject({ upstreamCostAtomic: COST, refundAtomic: 0n });
  });

  it("fails when the upstream served another model", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { app } = build(async () => ({ status: 200, json: { ...images, model: "zai/cogview-3" }, payment: exact(COST) }));
    expect((await post(app, cogview)).status).toBe(502);
  });

  it("refuses a replayed payment", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const upstream = vi.fn<UpstreamFn>();
    const { app } = build(upstream, {
      begin: () => {
        throw new SaleReplayError("0.0.77@5.6");
      },
    });
    expect((await post(app, cogview)).status).toBe(409);
    expect(upstream).not.toHaveBeenCalled();
  });
});

describe("GET /v1/models with image models", () => {
  it("lists image models with image output and per-image prices", async () => {
    const { app } = build(vi.fn<UpstreamFn>());
    const res = await request(app).get("/v1/models").expect(200);
    const cog = res.body.data.find((m: any) => m.id === "zai/cogview-4");
    expect(cog.architecture.output_modalities).toEqual(["image"]);
    expect(cog.pricing.per_image).toBe("0.0192");
    expect(cog.rhizo.kind).toBe("image");
    expect(res.body.data.filter((m: any) => m.rhizo.kind === "image").length).toBeGreaterThanOrEqual(17);
  });
});
