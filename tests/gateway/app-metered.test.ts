import { randomUUID } from "node:crypto";
import { encodePaymentSignatureHeader } from "@x402/core/http";
import type { RequestHandler } from "express";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PriceCeilingError } from "../../src/base/x402client.js";
import { loadConfig } from "../../src/config.js";
import { SaleReplayError, type SaleFinal } from "../../src/db/sales.js";
import { DEFAULT_LIMITS } from "../../src/agent/guards.js";
import { createBaseUpkeep } from "../../src/base/upkeep.js";
import { createApp, REFUND_AMOUNT_HEADER, REFUND_TX_HEADER, TOP_UP_MAX_UPSTREAM_ATOMIC, type SaleHooks } from "../../src/gateway/app.js";
import { HttpError } from "../../src/gateway/errors.js";
import { maxUpstreamFor, priceAtomic, type ChatBody } from "../../src/gateway/pricing.js";
import { createQuoter, type Quote, type QuoterDeps } from "../../src/gateway/quote.js";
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
// price(6272) = max(ceil(6272 * 1.2), 6272 + 3000) = 9272, and the ceiling for 9272 is 6272.
const PRICE = 9272n;

// Stands in for the upfront middleware: the payment settled before the handler.
function paidHeader(amount: bigint, settle = true): string {
  const payload = { transaction: randomUUID() };
  if (settle) {
    rememberUpfrontSettlement(payload, { network: "mainnet", payer: "0.0.77", txId: "0.0.77@5.6", amountAtomic: amount });
  }
  return encodePaymentSignatureHeader({ x402Version: 2, accepted: { network: "hedera:mainnet", amount: amount.toString() }, payload } as never);
}

const passThrough: RequestHandler = (_req, _res, next) => next();

function fakeSales(begin: SaleHooks["begin"] = () => 42) {
  return { begin: vi.fn(begin), finalize: vi.fn<(id: number, f: SaleFinal) => void>() };
}

function build(upstream: UpstreamFn, price = PRICE, quoteImpl?: Quote, sales = fakeSales()) {
  const onSettled = vi.fn();
  const sendRefund = vi.fn(async () => "0.0.5678@9.9");
  const payment = vi.fn(passThrough);
  const quote: Quote = quoteImpl ?? Object.assign(vi.fn(async () => price), { invalidate: vi.fn() });
  const app = createApp({ cfg, upstream, payment, onSettled, quote, sales, sendRefund });
  return { app, onSettled, payment, quote, sales, sendRefund };
}

const post = (app: ReturnType<typeof build>["app"], body: object, amount = PRICE) =>
  request(app).post("/v1/chat/completions").set("payment-signature", paidHeader(amount)).send(body);

const settled = (atomic: bigint, tx?: string) => ({
  scheme: "upto" as const,
  authorizedAtomic: 6272n,
  settledAtomic: atomic,
  transaction: tx,
  payTo: "0xbr",
});

afterEach(() => vi.restoreAllMocks());

describe("metered models (upfront, one sale row)", () => {
  it("begins a pending sale, caps the upstream at the ceiling, refunds the rest and finalizes the sale", async () => {
    const order: string[] = [];
    const sales = fakeSales(() => (order.push("begin"), 42));
    const upstream = vi.fn<UpstreamFn>(async () => {
      order.push("upstream");
      return { status: 200, json: { model: "claude-haiku-4-5-20251001", usage, choices: [{ message: { content: "ok" } }] }, payment: settled(2264n, "0xabc") };
    });
    const { app, sendRefund, onSettled } = build(upstream, PRICE, undefined, sales);
    const res = await post(app, haiku).expect(200);
    expect(order).toEqual(["begin", "upstream"]);
    expect(sales.begin).toHaveBeenCalledWith({
      env: "mainnet",
      payer: "0.0.77",
      paidAtomic: PRICE,
      customerTx: "0.0.77@5.6",
      requestId: expect.any(String),
      model: "anthropic/claude-haiku-4.5",
      provider: "blockrun",
    });
    expect(upstream.mock.calls[0]![2].maxPaymentAtomic).toBe(6272n);
    // price(2264) = 2264 + 3000 = 5264; refund = 9272 - 5264.
    expect(sendRefund).toHaveBeenCalledWith("mainnet", "0.0.77", 4008n);
    expect(sales.finalize).toHaveBeenCalledWith(42, {
      upstreamCostAtomic: 2264n,
      upstreamTx: "0xabc",
      refundAtomic: 4008n,
      refundTx: "0.0.5678@9.9",
      owed: false,
      upstreamScheme: "upto",
      upstreamPayTo: "0xbr",
    });
    expect(res.headers[REFUND_TX_HEADER.toLowerCase()]).toBe("0.0.5678@9.9");
    expect(res.headers[REFUND_AMOUNT_HEADER.toLowerCase()]).toBe("4008");
    expect(onSettled).not.toHaveBeenCalled();
  });

  it("sends no refund when price(actual) uses the whole payment", async () => {
    const { app, sendRefund, sales } = build(async () => ({ status: 200, json: { usage, choices: [{ message: { content: "ok" } }] }, payment: settled(6272n, "0xabc") }));
    const res = await post(app, haiku).expect(200);
    expect(sendRefund).not.toHaveBeenCalled();
    expect(sales.finalize.mock.calls[0]![1]).toMatchObject({ refundAtomic: 0n, refundTx: undefined });
    expect(res.headers[REFUND_TX_HEADER.toLowerCase()]).toBeUndefined();
  });

  it("uses the signed amount, not a fresh quote, for the ceiling and the refund", async () => {
    const quote = Object.assign(vi.fn().mockResolvedValueOnce(PRICE).mockResolvedValue(99999n), { invalidate: vi.fn() });
    const upstream = vi.fn<UpstreamFn>(async () => ({ status: 200, json: { usage, choices: [{ message: { content: "ok" } }] }, payment: settled(2000n) }));
    const { app, sales } = build(upstream, 0n, quote);
    await post(app, haiku).expect(200);
    expect(upstream.mock.calls[0]![2].maxPaymentAtomic).toBe(6272n);
    expect(sales.begin.mock.calls[0]![0].paidAtomic).toBe(PRICE);
    expect(sales.finalize.mock.calls[0]![1].refundAtomic).toBe(PRICE - 5000n);
  });

  it("refuses without calling the upstream when the signed amount differs from the quote, keeping the fixed fee", async () => {
    const upstream = vi.fn<UpstreamFn>();
    const { app, sendRefund, sales } = build(upstream);
    const res = await post(app, haiku, 10000n);
    expect(res.status).toBe(409);
    expect(upstream).not.toHaveBeenCalled();
    expect(sendRefund).toHaveBeenCalledWith("mainnet", "0.0.77", 7000n);
    expect(sales.finalize.mock.calls[0]![1]).toMatchObject({ upstreamCostAtomic: 0n, refundAtomic: 7000n });
  });

  it("computes the cost from usage when the upstream reports no settlement", async () => {
    const upstream: UpstreamFn = async () => ({
      status: 200,
      json: { model: "glm-5.3-flash", usage, choices: [{ message: { content: "ok" } }] },
      payment: { scheme: "upto", authorizedAtomic: 5000n, payTo: "0xlt" },
    });
    const { app, sales, sendRefund } = build(upstream, 8000n);
    await post(app, glm, 8000n).expect(200);
    expect(sales.begin.mock.calls[0]![0].provider).toBe("libertai");
    expect(sales.finalize.mock.calls[0]![1]).toMatchObject({ upstreamCostAtomic: 5000n, upstreamTx: undefined, refundAtomic: 0n });
    expect(sendRefund).not.toHaveBeenCalled();
  });

  it("counts a success without payment info as the full ceiling", async () => {
    const { app, sales } = build(async () => ({ status: 200, json: { usage, choices: [{ message: { content: "ok" } }] } }));
    await post(app, haiku).expect(200);
    expect(sales.finalize.mock.calls[0]![1]).toMatchObject({ upstreamCostAtomic: 6272n, refundAtomic: 0n });
  });

  it("on a ceiling hit: 502, no cost, refund minus the fixed fee, quote invalidated", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { app, sales, quote, sendRefund } = build(async () => {
      throw new PriceCeilingError(9000n, 6272n);
    });
    const res = await post(app, haiku);
    expect(res.status).toBe(502);
    expect(res.body.error.message).not.toContain("9000");
    expect(sendRefund).toHaveBeenCalledWith("mainnet", "0.0.77", PRICE - 3000n);
    expect(sales.finalize.mock.calls[0]![1]).toMatchObject({ upstreamCostAtomic: 0n, refundAtomic: PRICE - 3000n });
    expect(res.headers[REFUND_TX_HEADER.toLowerCase()]).toBe("0.0.5678@9.9");
    expect(quote.invalidate).toHaveBeenCalledOnce();
  });

  it("logs upstream error details, returns a generic message and refunds minus the fixed fee", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { app, sales } = build(async () => ({ status: 400, json: { error: { message: "secret upstream detail" } } }));
    const res = await post(app, haiku);
    expect(res.status).toBe(502);
    expect(res.body.error.message).not.toContain("secret");
    expect(err.mock.calls.flat().join(" ")).toContain("secret upstream detail");
    expect(sales.finalize.mock.calls[0]![1].refundAtomic).toBe(PRICE - 3000n);
  });

  it("charges price(upstream cost) when the wrong model answers after the upstream billed", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { app, sales } = build(async () => ({ status: 200, json: { model: "some-other-model", usage, choices: [{ message: { content: "ok" } }] }, payment: settled(2000n, "0xdef") }));
    await post(app, haiku).expect(502);
    expect(sales.finalize.mock.calls[0]![1]).toMatchObject({ upstreamCostAtomic: 2000n, upstreamTx: "0xdef", refundAtomic: PRICE - 5000n });
  });

  it("treats an empty completion as a failure: billed upstream, charged price(cost)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { app, sales } = build(async () => ({ status: 200, json: { usage, choices: [] }, payment: settled(2000n, "0xe") }));
    await post(app, haiku).expect(502);
    expect(sales.finalize.mock.calls[0]![1]).toMatchObject({ upstreamCostAtomic: 2000n, refundAtomic: PRICE - 5000n });
  });

  it("treats an empty completion as a failure: unbilled upstream, keeps only the fixed fee", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { app, sales } = build(async () => ({ status: 200, json: { usage, choices: [] }, payment: settled(0n) }));
    await post(app, haiku).expect(502);
    expect(sales.finalize.mock.calls[0]![1]).toMatchObject({ upstreamCostAtomic: 0n, refundAtomic: PRICE - 3000n });
  });

  it("charges price(authorization) when the call fails after signing", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { app, sales } = build(async () => {
      throw Object.assign(new Error("socket hang up"), { signedPayment: { scheme: "upto", authorizedAtomic: 6000n, payTo: "0xbr" } });
    });
    await post(app, haiku).expect(502);
    expect(sales.finalize.mock.calls[0]![1]).toMatchObject({ upstreamCostAtomic: 6000n, upstreamTx: undefined, refundAtomic: PRICE - 9000n });
  });

  it("records a failed refund as owed, with the tx id the transfer carried, and omits the tx header", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { app, sales, sendRefund } = build(async () => ({ status: 200, json: { usage, choices: [{ message: { content: "ok" } }] }, payment: settled(2000n, "0xabc") }));
    sendRefund.mockRejectedValue(Object.assign(new Error("receipt timeout"), { txId: "0.0.5678@7.7" }));
    const res = await post(app, haiku).expect(200);
    expect(sales.finalize.mock.calls[0]![1]).toMatchObject({ refundAtomic: PRICE - 5000n, refundTx: "0.0.5678@7.7", owed: true });
    expect(res.headers[REFUND_TX_HEADER.toLowerCase()]).toBeUndefined();
    expect(res.headers[REFUND_AMOUNT_HEADER.toLowerCase()]).toBe(String(PRICE - 5000n));
  });

  it("logs the whole outcome when finalizing the sale fails, and still answers", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const sales = fakeSales();
    sales.finalize.mockImplementation(() => {
      throw new Error("disk full");
    });
    const { app } = build(async () => ({ status: 200, json: { usage, choices: [{ message: { content: "ok" } }] }, payment: settled(2264n, "0xabc") }), PRICE, undefined, sales);
    const res = await post(app, haiku).expect(200);
    expect(res.headers[REFUND_TX_HEADER.toLowerCase()]).toBe("0.0.5678@9.9");
    const logged = err.mock.calls.flat().join(" ");
    for (const part of ["disk full", "0.0.77@5.6", "upstream cost 2264 tx 0xabc", "refund 4008 tx 0.0.5678@9.9"]) expect(logged).toContain(part);
  });

  it("refuses a replayed settlement: 409, no upstream call, no refund", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const upstream = vi.fn<UpstreamFn>();
    const sales = fakeSales(() => {
      throw new SaleReplayError("0.0.77@5.6");
    });
    const { app, sendRefund } = build(upstream, PRICE, undefined, sales);
    const res = await post(app, haiku);
    expect(res.status).toBe(409);
    expect(upstream).not.toHaveBeenCalled();
    expect(sendRefund).not.toHaveBeenCalled();
    expect(sales.finalize).not.toHaveBeenCalled();
  });

  it("fails closed when the ledger cannot record the sale: 503, no upstream call, tx id logged", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const upstream = vi.fn<UpstreamFn>();
    const sales = fakeSales(() => {
      throw new Error("SQLITE_BUSY: database is locked");
    });
    const { app, sendRefund } = build(upstream, PRICE, undefined, sales);
    const res = await post(app, haiku);
    expect(res.status).toBe(503);
    expect(upstream).not.toHaveBeenCalled();
    expect(sendRefund).not.toHaveBeenCalled();
    expect(err.mock.calls.flat().join(" ")).toContain("0.0.77@5.6");
  });

  it("answers 500 and pays nothing upstream when no settlement was recorded", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const upstream = vi.fn<UpstreamFn>();
    const { app, sendRefund, sales } = build(upstream);
    const res = await request(app).post("/v1/chat/completions").set("payment-signature", paidHeader(PRICE, false)).send(haiku);
    expect(res.status).toBe(500);
    expect(upstream).not.toHaveBeenCalled();
    expect(sendRefund).not.toHaveBeenCalled();
    expect(sales.begin).not.toHaveBeenCalled();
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

  it.each([
    ["0.006", 503],
    ["0.006272", 402],
    [null, 402],
  ])("checks the Base USDC balance (%s) against the upstream ceiling before asking payment", async (usdc, status) => {
    const app = createApp({
      cfg,
      upstream: vi.fn(),
      payment: (_req, res) => void res.status(402).json({}),
      onSettled: () => {},
      quote: Object.assign(vi.fn(async () => PRICE), { invalidate: vi.fn() }),
      baseBalance: { get: async () => ({ address: "0x0", usdc, eth: null, explorerUrl: "" }) },
    });
    expect((await request(app).post("/v1/chat/completions").send(haiku)).status).toBe(status);
  });

  describe("Base top-up before an upfront 503", () => {
    const appWith = (balance: { usdc: string }, topUpBase?: (o: { needUsd: number }) => Promise<unknown>, topUpTimeoutMs?: number) =>
      createApp({
        cfg,
        upstream: vi.fn(),
        payment: (_req, res) => void res.status(402).json({}),
        onSettled: () => {},
        quote: Object.assign(vi.fn(async () => PRICE), { invalidate: vi.fn() }),
        baseBalance: { get: async () => ({ address: "0x0", usdc: balance.usdc, eth: null, explorerUrl: "" }) },
        topUpBase,
        topUpTimeoutMs,
      });
    const send = (app: ReturnType<typeof appWith>) => request(app).post("/v1/chat/completions").send(haiku);

    it("serves the request when the top-up raises the balance", async () => {
      const balance = { usdc: "0.006" };
      const topUpBase = vi.fn(async () => void (balance.usdc = "5"));
      expect((await send(appWith(balance, topUpBase))).status).toBe(402);
      expect(topUpBase).toHaveBeenCalledOnce();
    });

    it("asks the top-up for the Base USDC the upstream payment needs", async () => {
      const topUpBase = vi.fn(async () => {});
      await send(appWith({ usdc: "0.006" }, topUpBase));
      expect(topUpBase).toHaveBeenCalledExactlyOnceWith({ needUsd: Number(maxUpstreamFor(PRICE)) / 1e6 });
    });

    it("serves the request when the upkeep refills Base USDC from Aave", async () => {
      const world = { usdc: 0.006, aToken: 10 };
      const balance = { usdc: "0.006" };
      const upkeep = createBaseUpkeep({
        readWallet: async () => ({ usdc: world.usdc, eth: 1 }),
        readATokenUsd: async () => world.aToken,
        ethUsd: async () => 2000,
        gasUsd: async () => ({ withdraw: 0.004, swap: 0.007 }),
        spendPerDayUsd: () => 0,
        lastTopUpAt: () => null,
        withdraw: async (usd) => {
          const v = usd === "all" ? world.aToken : usd;
          world.aToken -= v;
          world.usdc += v;
          balance.usdc = String(world.usdc);
          return "ok";
        },
        buyEth: async () => "ok",
        limits: DEFAULT_LIMITS,
        log: () => {},
      });
      expect((await send(appWith(balance, upkeep.tick))).status).toBe(402);
      expect(world.aToken).toBeLessThan(10);
    });

    it("answers 503 without a top-up hook", async () => {
      expect((await send(appWith({ usdc: "0.006" }))).status).toBe(503);
    });

    it("answers 503 when the top-up leaves the balance short, fails or times out", async () => {
      expect((await send(appWith({ usdc: "0.006" }, async () => {}))).status).toBe(503);
      expect((await send(appWith({ usdc: "0.006" }, async () => Promise.reject(new Error("boom"))))).status).toBe(503);
      const balance = { usdc: "0.006" };
      const late = () => new Promise<void>((r) => setTimeout(() => r(void (balance.usdc = "5")), 200));
      expect((await send(appWith(balance, late, 20))).status).toBe(503);
    });

    it("never calls the top-up for an upstream payment above TOP_UP_MAX_UPSTREAM_ATOMIC", async () => {
      const topUpBase = vi.fn(async () => {});
      let paid = 0n;
      while (maxUpstreamFor(paid) <= TOP_UP_MAX_UPSTREAM_ATOMIC) paid += 1_000_000n;
      const app = createApp({
        cfg,
        upstream: vi.fn(),
        payment: (_req, res) => void res.status(402).json({}),
        onSettled: () => {},
        quote: Object.assign(vi.fn(async () => paid), { invalidate: vi.fn() }),
        baseBalance: { get: async () => ({ address: "0x0", usdc: "0.006", eth: null, explorerUrl: "" }) },
        topUpBase,
      });
      expect((await send(app)).status).toBe(503);
      expect(topUpBase).not.toHaveBeenCalled();
    });

    it("never calls the top-up when the balance covers the request", async () => {
      const topUpBase = vi.fn(async () => {});
      expect((await send(appWith({ usdc: "5" }, topUpBase))).status).toBe(402);
      expect(topUpBase).not.toHaveBeenCalled();
    });
  });

  it("rate limits metered requests that miss the quote cache, payment-signature or not", async () => {
    const quote = Object.assign(vi.fn(async () => 7527n), { invalidate: vi.fn() });
    const app = createApp({
      cfg,
      upstream: vi.fn(async () => ({ status: 200, json: { choices: [{ message: { content: "ok" } }] } })),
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

describe("metered models billed on max_tokens (upstream exact)", () => {
  const gpt = { model: "openai/gpt-6.2-sol", messages: [{ role: "user", content: "hi" }] };
  const QUOTE = 2010n;
  const GPT_PRICE = priceAtomic(QUOTE);
  const exact = (settled?: bigint, tx?: string) => ({
    scheme: "exact" as const,
    authorizedAtomic: QUOTE,
    ...(settled !== undefined ? { settledAtomic: settled, transaction: tx } : {}),
    payTo: "0xbr",
  });

  it("charges price(quote), keeps it all and sends no refund transfer", async () => {
    const probe = vi.fn<QuoterDeps["probe"]>(async () => QUOTE);
    const upstream = vi.fn<UpstreamFn>(async () => ({ status: 200, json: { model: "gpt-6.2-sol", usage, choices: [{ message: { content: "ok" } }] }, payment: exact(QUOTE, "0xexact") }));
    const { app, sendRefund, sales } = build(upstream, 0n, createQuoter({ probe }));
    expect(GPT_PRICE).toBe(5010n);
    const res = await post(app, gpt, GPT_PRICE).expect(200);
    const sent = upstream.mock.calls[0]!;
    expect((sent[1] as ChatBody).max_tokens).toBe(4096);
    expect(probe.mock.calls[0]![1]).toEqual(sent[1]);
    expect(sent[2].maxPaymentAtomic).toBe(maxUpstreamFor(GPT_PRICE));
    expect(sent[2].maxPaymentAtomic! >= QUOTE).toBe(true);
    expect(sendRefund).not.toHaveBeenCalled();
    expect(sales.finalize).toHaveBeenCalledWith(42, {
      upstreamCostAtomic: QUOTE,
      upstreamTx: "0xexact",
      refundAtomic: 0n,
      refundTx: undefined,
      owed: false,
      upstreamScheme: "exact",
      upstreamPayTo: "0xbr",
    });
    expect(res.headers[REFUND_AMOUNT_HEADER.toLowerCase()]).toBeUndefined();
  });

  it("counts the full authorization when an exact payment reports no settlement", async () => {
    const { app, sales, sendRefund } = build(async () => ({ status: 200, json: { model: "gpt-6.2-sol", usage, choices: [{ message: { content: "ok" } }] }, payment: exact() }), GPT_PRICE);
    await post(app, gpt, GPT_PRICE).expect(200);
    expect(sales.finalize.mock.calls[0]![1]).toMatchObject({ upstreamCostAtomic: QUOTE, refundAtomic: 0n });
    expect(sendRefund).not.toHaveBeenCalled();
  });

  it("refunds minus the fixed fee when the upstream fails without settling", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { app, sales, sendRefund } = build(async () => ({ status: 500, json: { error: { message: "boom" } }, payment: exact() }), GPT_PRICE);
    await post(app, gpt, GPT_PRICE).expect(502);
    expect(sendRefund).toHaveBeenCalledWith("mainnet", "0.0.77", GPT_PRICE - 3000n);
    expect(sales.finalize.mock.calls[0]![1]).toMatchObject({ upstreamCostAtomic: 0n, refundAtomic: GPT_PRICE - 3000n });
  });

  it("answers 429 with the upstream's Retry-After, refunding minus the fixed fee when nothing was billed", async () => {
    const err = vi.spyOn(console, "warn").mockImplementation(() => {});
    const upstream = vi.fn<UpstreamFn>(async () => ({ status: 429, json: { error: { message: "slow down" } }, payment: exact(), retryAfterSec: 20 }));
    const { app, sales, sendRefund } = build(upstream, GPT_PRICE);
    const res = await post(app, gpt, GPT_PRICE).expect(429);
    expect(res.headers["retry-after"]).toBe("20");
    expect(upstream).toHaveBeenCalledOnce();
    expect(res.headers["x-rhizo-served-model"]).toBeUndefined();
    expect(err).toHaveBeenCalledWith(expect.stringMatching(/^level=warn \[upstream\] openai\/\S+ request=\S+ payer=0\.0\.77 rate limited, retry after 20s$/));
    expect(sendRefund).toHaveBeenCalledWith("mainnet", "0.0.77", GPT_PRICE - 3000n);
    expect(sales.finalize.mock.calls[0]![1]).toMatchObject({ upstreamCostAtomic: 0n });
  });
});

describe("metered model served as another model", () => {
  it("refuses the answer with 502 and no substitution headers", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const upstream = vi.fn<UpstreamFn>(async () => ({
      status: 200,
      json: { model: "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning", usage, choices: [{ message: { content: "ok" } }] },
      payment: settled(2264n, "0xabc"),
    }));
    const { app } = build(upstream);
    const res = await post(app, haiku).expect(502);
    expect(res.body.error.message).toBe("upstream served a different model");
    expect(upstream).toHaveBeenCalledOnce();
    expect(res.headers["x-rhizo-served-model"]).toBeUndefined();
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

  it("marks max_tokens-billed models", async () => {
    const data = (await request(build(vi.fn()).app).get("/v1/models")).body.data as Array<{ id: string; rhizo: Record<string, unknown> }>;
    const billing = (id: string) => data.find((m) => m.id === id)?.rhizo.upstream_billing;
    expect(billing("openai/gpt-6.2-sol")).toBe("max_tokens");
    expect(billing("google/gemini-3.1-pro")).toBe("max_tokens");
    expect(billing("anthropic/claude-sonnet-5.5")).toBe("usage");
    expect(billing("anthropic/claude-opus-5.5")).toBe("usage");
    expect(billing("nvidia/nemotron-3-super-120b")).toBeUndefined();
  });
});
