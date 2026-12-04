import { randomUUID } from "node:crypto";
import { encodePaymentSignatureHeader } from "@x402/core/http";
import type { RequestHandler } from "express";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PriceCeilingError } from "../../src/base/x402client.js";
import { loadConfig } from "../../src/config.js";
import { createApp, REFUND_AMOUNT_HEADER, REFUND_TX_HEADER } from "../../src/gateway/app.js";
import { HttpError } from "../../src/gateway/errors.js";
import { createQuoter, type Quote } from "../../src/gateway/quote.js";
import type { UpstreamFn } from "../../src/gateway/upstream.js";
import { rememberUpfrontSettlement } from "../../src/gateway/x402.js";

const cfg = loadConfig({
  AGENT_PRIVATE_KEY: `0x${"11".repeat(32)}`,
  ENABLED_NETWORKS: "testnet,mainnet",
  HEDERA_TESTNET_ACCOUNT: "0.0.1234",
  HEDERA_MAINNET_ACCOUNT: "0.0.5678",
});

const haiku = { model: "anthropic/claude-haiku-4.5", messages: [{ role: "user", content: "hi" }] };
const glm = { model: "zai/glm-5.3-flash", messages: [{ role: "user", content: "hi" }] };
const usage = { prompt_tokens: 31, completion_tokens: 4 };

// Stands in for the upfront middleware: the payment settled before the handler.
function paidHeader(amount: bigint, settle = true): string {
  const payload = { transaction: randomUUID() };
  if (settle) {
    rememberUpfrontSettlement(payload, { network: "mainnet", payer: "0.0.77", txId: "0.0.77@5.6", amountAtomic: amount });
  }
  return encodePaymentSignatureHeader({ x402Version: 2, accepted: { network: "hedera:mainnet", amount: amount.toString() }, payload } as never);
}

const passThrough: RequestHandler = (_req, _res, next) => next();

function build(upstream: UpstreamFn, price = 7527n, quoteImpl?: Quote) {
  const onSettled = vi.fn();
  const onUpstreamCost = vi.fn();
  const refund = vi.fn(async (r: { paidAtomic: bigint; upstreamCostAtomic: bigint }) => {
    const charge = (r.upstreamCostAtomic * 120n + 99n) / 100n;
    const refundAtomic = r.paidAtomic - charge - 1000n > 0n ? r.paidAtomic - charge - 1000n : 0n;
    return { chargeAtomic: charge, refundAtomic, txId: refundAtomic > 0n ? "0.0.5678@9.9" : undefined };
  });
  const payment = vi.fn(passThrough);
  const quote: Quote = quoteImpl ?? Object.assign(vi.fn(async () => price), { invalidate: vi.fn() });
  const app = createApp({ cfg, upstream, payment, onSettled, onUpstreamCost, quote, refund });
  return { app, onSettled, onUpstreamCost, payment, quote, refund };
}

const post = (app: ReturnType<typeof build>["app"], body: object, amount = 7527n) =>
  request(app).post("/v1/chat/completions").set("payment-signature", paidHeader(amount)).send(body);

afterEach(() => vi.restoreAllMocks());

describe("metered models (upfront)", () => {
  it("records revenue, caps the upstream at paid / 1.2 and refunds the unused part with a header", async () => {
    const upstream = vi.fn<UpstreamFn>(async () => ({
      status: 200,
      json: { model: "claude-haiku-4-5-20251001", usage, choices: [] },
      payment: { scheme: "upto", authorizedAtomic: 6272n, settledAtomic: 2264n, transaction: "0xabc", payTo: "0xbr" },
    }));
    const { app, onSettled, onUpstreamCost, refund } = build(upstream);
    const res = await post(app, haiku).expect(200);
    expect(upstream.mock.calls[0]![2].maxPaymentAtomic).toBe(6272n);
    expect(onSettled).toHaveBeenCalledWith(
      expect.objectContaining({ network: "mainnet", payer: "0.0.77", txId: "0.0.77@5.6", amountAtomic: 7527n }),
    );
    expect(onUpstreamCost.mock.calls[0]![0]).toMatchObject({ provider: "blockrun", costAtomic: 2264n, payTo: "0xbr", transaction: "0xabc" });
    expect(refund).toHaveBeenCalledWith(expect.objectContaining({ env: "mainnet", payer: "0.0.77", paidAtomic: 7527n, upstreamCostAtomic: 2264n }));
    expect(res.headers[REFUND_TX_HEADER.toLowerCase()]).toBe("0.0.5678@9.9");
    expect(res.headers[REFUND_AMOUNT_HEADER.toLowerCase()]).toBe(String(7527n - 2717n - 1000n));
  });

  it("uses the signed amount, not a fresh quote, for the ceiling and the refund", async () => {
    const quote = Object.assign(vi.fn().mockResolvedValueOnce(7527n).mockResolvedValue(99999n), { invalidate: vi.fn() });
    const upstream = vi.fn<UpstreamFn>(async () => ({ status: 200, json: { usage, choices: [] }, payment: { scheme: "upto", authorizedAtomic: 6000n, settledAtomic: 2000n, payTo: "0xbr" } }));
    const { app, refund } = build(upstream, 0n, quote);
    await post(app, haiku).expect(200);
    expect(upstream.mock.calls[0]![2].maxPaymentAtomic).toBe(6272n);
    expect(refund.mock.calls[0]![0].paidAtomic).toBe(7527n);
  });

  it("refuses without calling the upstream when the signed amount differs from the quote, refunding in full", async () => {
    const upstream = vi.fn<UpstreamFn>();
    const { app, refund, onSettled } = build(upstream, 7527n);
    const res = await post(app, haiku, 8000n);
    expect(res.status).toBe(409);
    expect(upstream).not.toHaveBeenCalled();
    expect(onSettled.mock.calls[0]![0].amountAtomic).toBe(8000n);
    expect(refund.mock.calls[0]![0]).toMatchObject({ paidAtomic: 8000n, upstreamCostAtomic: 0n });
  });

  it("computes the cost from usage when the upstream reports no settlement", async () => {
    const upstream: UpstreamFn = async () => ({
      status: 200,
      json: { model: "glm-5.3-flash", usage, choices: [] },
      payment: { scheme: "upto", authorizedAtomic: 5000n, payTo: "0xlt" },
    });
    const { app, onUpstreamCost, refund } = build(upstream, 6000n);
    await post(app, glm, 6000n).expect(200);
    expect(onUpstreamCost.mock.calls[0]![0]).toMatchObject({ provider: "libertai", costAtomic: 5000n, transaction: undefined });
    expect(refund.mock.calls[0]![0].upstreamCostAtomic).toBe(5000n);
  });

  it("counts a success without payment info as the full ceiling", async () => {
    const { app, onUpstreamCost, refund } = build(async () => ({ status: 200, json: { usage, choices: [] } }));
    await post(app, haiku).expect(200);
    expect(onUpstreamCost.mock.calls[0]![0].costAtomic).toBe(6272n);
    expect(refund.mock.calls[0]![0].upstreamCostAtomic).toBe(6272n);
  });

  it("on a ceiling hit: 502, no cost row, full refund, quote invalidated", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { app, onUpstreamCost, refund, quote } = build(async () => {
      throw new PriceCeilingError(9000n, 6272n);
    });
    const res = await post(app, haiku);
    expect(res.status).toBe(502);
    expect(res.body.error.message).not.toContain("9000");
    expect(onUpstreamCost).not.toHaveBeenCalled();
    expect(refund.mock.calls[0]![0].upstreamCostAtomic).toBe(0n);
    expect(res.headers[REFUND_TX_HEADER.toLowerCase()]).toBe("0.0.5678@9.9");
    expect(quote.invalidate).toHaveBeenCalledOnce();
  });

  it("logs upstream error details, returns a generic message and refunds in full", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { app, refund } = build(async () => ({ status: 400, json: { error: { message: "secret upstream detail" } } }));
    const res = await post(app, haiku);
    expect(res.status).toBe(502);
    expect(res.body.error.message).not.toContain("secret");
    expect(err.mock.calls.flat().join(" ")).toContain("secret upstream detail");
    expect(refund.mock.calls[0]![0].upstreamCostAtomic).toBe(0n);
  });

  it("records the upstream cost but refunds in full when the wrong model answers", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { app, onUpstreamCost, refund } = build(async () => ({
      status: 200,
      json: { model: "some-other-model", usage, choices: [] },
      payment: { scheme: "upto", authorizedAtomic: 6272n, settledAtomic: 2000n, transaction: "0xdef", payTo: "0xbr" },
    }));
    await post(app, haiku).expect(502);
    expect(onUpstreamCost.mock.calls[0]![0].costAtomic).toBe(2000n);
    expect(refund.mock.calls[0]![0].upstreamCostAtomic).toBe(0n);
  });

  it("records a pending cost at the authorized amount when the call fails after signing", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { app, onUpstreamCost, refund } = build(async () => {
      throw Object.assign(new Error("socket hang up"), { signedPayment: { scheme: "upto", authorizedAtomic: 6000n, payTo: "0xbr" } });
    });
    await post(app, haiku).expect(502);
    expect(onUpstreamCost.mock.calls[0]![0]).toMatchObject({ costAtomic: 6000n, payTo: "0xbr", transaction: undefined });
    expect(refund.mock.calls[0]![0].upstreamCostAtomic).toBe(0n);
  });

  it("refuses a replayed settlement: 409, no upstream call, no refund, no second revenue row", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const upstream = vi.fn<UpstreamFn>();
    const onSettled = vi.fn();
    const refund = vi.fn();
    const reserveRefund = vi.fn();
    const seen = new Set<string>(["0.0.77@5.6"]);
    const app = createApp({
      cfg,
      upstream,
      payment: passThrough,
      onSettled,
      refund,
      reserveRefund,
      alreadySettled: (tx) => seen.has(tx),
      quote: Object.assign(vi.fn(async () => 7527n), { invalidate: vi.fn() }),
    });
    const res = await post(app, haiku);
    expect(res.status).toBe(409);
    expect(upstream).not.toHaveBeenCalled();
    expect(refund).not.toHaveBeenCalled();
    expect(reserveRefund).not.toHaveBeenCalled();
    expect(onSettled).not.toHaveBeenCalled();
  });

  it("reserves the worst-case refund before the upstream call and hands its id to the refund", async () => {
    const order: string[] = [];
    const reserveRefund = vi.fn(() => {
      order.push("reserve");
      return 42;
    });
    const upstream = vi.fn<UpstreamFn>(async () => {
      order.push("upstream");
      return { status: 200, json: { usage, choices: [] }, payment: { scheme: "upto", authorizedAtomic: 6272n, settledAtomic: 2000n, payTo: "0xbr" } };
    });
    const refund = vi.fn(async (_r: { pendingId?: number; upstreamCostAtomic: bigint }) => ({ chargeAtomic: 2400n, refundAtomic: 4127n }));
    const app = createApp({
      cfg,
      upstream,
      payment: passThrough,
      onSettled: () => order.push("revenue"),
      refund,
      reserveRefund,
      alreadySettled: () => false,
      quote: Object.assign(vi.fn(async () => 7527n), { invalidate: vi.fn() }),
    });
    await post(app, haiku).expect(200);
    expect(order).toEqual(["revenue", "reserve", "upstream"]);
    expect(reserveRefund).toHaveBeenCalledWith({ env: "mainnet", payer: "0.0.77", paidAtomic: 7527n, requestId: expect.any(String) });
    expect(refund.mock.calls[0]![0]).toMatchObject({ pendingId: 42, upstreamCostAtomic: 2000n });
  });

  it("answers 500 and pays nothing upstream when no settlement was recorded", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const upstream = vi.fn<UpstreamFn>();
    const { app, refund } = build(upstream);
    const res = await request(app).post("/v1/chat/completions").set("payment-signature", paidHeader(7527n, false)).send(haiku);
    expect(res.status).toBe(500);
    expect(upstream).not.toHaveBeenCalled();
    expect(refund).not.toHaveBeenCalled();
  });

  it("answers 503 before any payment ask when the quote fails", async () => {
    const quote = vi.fn(async () => {
      throw new HttpError(503, "could not price", "service_unavailable");
    });
    const { app, payment } = build(vi.fn(), 0n, quote);
    const res = await request(app).post("/v1/chat/completions").send(haiku);
    expect(res.status).toBe(503);
    expect(payment).not.toHaveBeenCalled();
  });

  it("rate limits metered requests that miss the quote cache, payment-signature or not", async () => {
    const quote = Object.assign(vi.fn(async () => 7527n), { invalidate: vi.fn() });
    const app = createApp({
      cfg,
      upstream: vi.fn(async () => ({ status: 200, json: { choices: [] } })),
      payment: (_req, res) => void res.status(402).json({}),
      onSettled: () => {},
      quote,
      unpaidMeteredPerMinute: 2,
    });
    const send = (sig?: string) => {
      const r = request(app).post("/v1/chat/completions");
      return (sig ? r.set("payment-signature", sig) : r).send(haiku);
    };
    expect((await send()).status).toBe(402);
    expect((await send("garbage")).status).toBe(402);
    expect((await send("garbage")).status).toBe(429);
    expect((await send(paidHeader(7527n))).status).toBe(429);
    expect(quote).toHaveBeenCalledTimes(2);
    const free = { ...haiku, model: "nvidia/nemotron-3-super-120b" };
    expect((await request(app).post("/v1/chat/completions").send(free)).status).toBe(402);
  });

  it("lets quote-cache hits through the limiter since they never probe", async () => {
    const probe = vi.fn(async () => 6272n);
    const app = createApp({
      cfg,
      upstream: vi.fn(),
      payment: (_req, res) => void res.status(402).json({}),
      onSettled: () => {},
      quote: createQuoter({ probe }),
      unpaidMeteredPerMinute: 1,
    });
    for (let i = 0; i < 3; i++) expect((await request(app).post("/v1/chat/completions").send(haiku)).status).toBe(402);
    expect(probe).toHaveBeenCalledOnce();
    expect((await request(app).post("/v1/chat/completions").send({ ...haiku, max_tokens: 3000 })).status).toBe(429);
  });

  it.each([
    [1, 402],
    [0, 429],
  ])("with TRUST_PROXY_HOPS=%i, X-Forwarded-For picks the bucket (second client gets %i)", async (hops, second) => {
    const proxied = loadConfig({
      AGENT_PRIVATE_KEY: `0x${"11".repeat(32)}`,
      ENABLED_NETWORKS: "mainnet",
      HEDERA_MAINNET_ACCOUNT: "0.0.5678",
      TRUST_PROXY_HOPS: String(hops),
    });
    const app = createApp({
      cfg: proxied,
      upstream: vi.fn(),
      payment: (_req, res) => void res.status(402).json({}),
      onSettled: () => {},
      quote: Object.assign(vi.fn(async () => 7527n), { invalidate: vi.fn() }),
      unpaidMeteredPerMinute: 1,
    });
    const from = (ip: string) => request(app).post("/v1/chat/completions").set("X-Forwarded-For", ip).send(haiku);
    expect((await from("203.0.113.1")).status).toBe(402);
    expect((await from("203.0.113.1")).status).toBe(429);
    expect((await from("203.0.113.2")).status).toBe(second);
  });
});

describe("GET /v1/models", () => {
  it("lists paid models only when mainnet is enabled, with Rhizo's marked-up prices", async () => {
    const both = await request(build(vi.fn()).app).get("/v1/models");
    const haikuRow = both.body.data.find((m: { id: string }) => m.id === "anthropic/claude-haiku-4.5");
    expect(haikuRow.pricing).toMatchObject({ prompt: "0.0000012", completion: "0.000006" });
    const testnetOnly = loadConfig({ AGENT_PRIVATE_KEY: `0x${"11".repeat(32)}`, HEDERA_TESTNET_ACCOUNT: "0.0.1234" });
    const app = createApp({ cfg: testnetOnly, upstream: vi.fn(), payment: passThrough, onSettled: () => {} });
    const ids = (await request(app).get("/v1/models")).body.data.map((m: { id: string }) => m.id);
    expect(ids).toContain("nvidia/nemotron-3-super-120b");
    expect(ids).not.toContain("anthropic/claude-haiku-4.5");
  });
});
