import { encodePaymentResponseHeader } from "@x402/core/http";
import type { RequestHandler } from "express";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PriceCeilingError } from "../../src/base/x402client.js";
import { loadConfig } from "../../src/config.js";
import { createApp } from "../../src/gateway/app.js";
import { HttpError } from "../../src/gateway/errors.js";
import type { UpstreamFn } from "../../src/gateway/upstream.js";

const cfg = loadConfig({
  AGENT_PRIVATE_KEY: `0x${"11".repeat(32)}`,
  ENABLED_NETWORKS: "testnet,mainnet",
  HEDERA_TESTNET_ACCOUNT: "0.0.1234",
  HEDERA_MAINNET_ACCOUNT: "0.0.5678",
});

const settledMainnet: RequestHandler = (_req, res, next) => {
  res.setHeader(
    "PAYMENT-RESPONSE",
    encodePaymentResponseHeader({ success: true, payer: "0.0.77", transaction: "0.0.77@5.6", network: "hedera:mainnet" }),
  );
  next();
};

const haiku = { model: "anthropic/claude-haiku-4.5", messages: [{ role: "user", content: "hi" }] };
const glm = { model: "zai/glm-5.3-flash", messages: [{ role: "user", content: "hi" }] };
const usage = { prompt_tokens: 31, completion_tokens: 4 };

function build(upstream: UpstreamFn, quote = vi.fn(async () => 7527n)) {
  const onSettled = vi.fn();
  const onUpstreamCost = vi.fn();
  const payment = vi.fn(settledMainnet);
  const app = createApp({ cfg, upstream, payment, onSettled, onUpstreamCost, quote });
  return { app, onSettled, onUpstreamCost, payment, quote };
}

afterEach(() => vi.restoreAllMocks());

describe("metered models", () => {
  it("caps the upstream at paid / 1.2 and passes the settled cost to the ledger and refund", async () => {
    const upstream = vi.fn<UpstreamFn>(async () => ({
      status: 200,
      json: { model: "claude-haiku-4-5-20251001", usage, choices: [] },
      payment: { scheme: "upto", authorizedAtomic: 6272n, settledAtomic: 2264n, transaction: "0xabc", payTo: "0xbr" },
    }));
    const { app, onSettled, onUpstreamCost } = build(upstream);
    await request(app).post("/v1/chat/completions").send(haiku).expect(200);
    expect(upstream.mock.calls[0]![2].maxPaymentAtomic).toBe(6272n);
    expect(onUpstreamCost).toHaveBeenCalledWith(
      expect.objectContaining({
        env: "mainnet",
        provider: "blockrun",
        model: "anthropic/claude-haiku-4.5",
        costAtomic: 2264n,
        payTo: "0xbr",
        transaction: "0xabc",
      }),
    );
    await vi.waitFor(() => expect(onSettled).toHaveBeenCalledOnce());
    expect(onSettled.mock.calls[0]![0]).toMatchObject({
      network: "mainnet",
      payer: "0.0.77",
      amountAtomic: 7527n,
      upstreamCostAtomic: 2264n,
    });
  });

  it("computes the cost from usage when the upstream reports no settlement", async () => {
    const upstream: UpstreamFn = async () => ({
      status: 200,
      json: { model: "glm-5.3-flash", usage, choices: [] },
      payment: { scheme: "upto", authorizedAtomic: 5000n, payTo: "0xlt" },
    });
    const { app, onSettled, onUpstreamCost } = build(upstream, vi.fn(async () => 6000n));
    await request(app).post("/v1/chat/completions").send(glm).expect(200);
    expect(onUpstreamCost.mock.calls[0]![0]).toMatchObject({ provider: "libertai", costAtomic: 5000n, transaction: undefined });
    await vi.waitFor(() => expect(onSettled).toHaveBeenCalledOnce());
    expect(onSettled.mock.calls[0]![0].upstreamCostAtomic).toBe(5000n);
  });

  it("answers 502 without settling when the upstream asks more than the ceiling", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const upstream: UpstreamFn = async () => {
      throw new PriceCeilingError(9000n, 6272n);
    };
    const { app, onSettled, onUpstreamCost } = build(upstream);
    const res = await request(app).post("/v1/chat/completions").send(haiku);
    expect(res.status).toBe(502);
    expect(res.body.error.message).not.toContain("9000");
    await new Promise((r) => setTimeout(r, 20));
    expect(onSettled).not.toHaveBeenCalled();
    expect(onUpstreamCost).not.toHaveBeenCalled();
  });

  it("logs upstream error details and returns a generic message", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { app } = build(async () => ({ status: 400, json: { error: { message: "secret upstream detail" } } }));
    const res = await request(app).post("/v1/chat/completions").send(haiku);
    expect(res.status).toBe(502);
    expect(res.body.error.message).not.toContain("secret");
    expect(err.mock.calls.flat().join(" ")).toContain("secret upstream detail");
  });

  it("records the upstream cost even when the response is then rejected", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { app, onUpstreamCost, onSettled } = build(async () => ({
      status: 200,
      json: { model: "some-other-model", usage, choices: [] },
      payment: { scheme: "upto", authorizedAtomic: 6272n, settledAtomic: 2000n, transaction: "0xdef", payTo: "0xbr" },
    }));
    await request(app).post("/v1/chat/completions").send(haiku).expect(502);
    expect(onUpstreamCost.mock.calls[0]![0].costAtomic).toBe(2000n);
    await new Promise((r) => setTimeout(r, 20));
    expect(onSettled).not.toHaveBeenCalled();
  });

  it("answers 503 before any payment ask when the quote fails", async () => {
    const quote = vi.fn(async () => {
      throw new HttpError(503, "could not price", "service_unavailable");
    });
    const { app, payment } = build(vi.fn(), quote);
    const res = await request(app).post("/v1/chat/completions").send(haiku);
    expect(res.status).toBe(503);
    expect(payment).not.toHaveBeenCalled();
  });
});

describe("GET /v1/models", () => {
  it("lists paid models only when mainnet is enabled, with Rhizo's marked-up prices", async () => {
    const both = await request(build(vi.fn()).app).get("/v1/models");
    const haikuRow = both.body.data.find((m: { id: string }) => m.id === "anthropic/claude-haiku-4.5");
    expect(haikuRow.pricing).toMatchObject({ prompt: "0.0000012", completion: "0.000006" });
    const testnetOnly = loadConfig({ AGENT_PRIVATE_KEY: `0x${"11".repeat(32)}`, HEDERA_TESTNET_ACCOUNT: "0.0.1234" });
    const app = createApp({ cfg: testnetOnly, upstream: vi.fn(), payment: settledMainnet, onSettled: () => {} });
    const ids = (await request(app).get("/v1/models")).body.data.map((m: { id: string }) => m.id);
    expect(ids).toContain("nvidia/nemotron-3-super-120b");
    expect(ids).not.toContain("anthropic/claude-haiku-4.5");
  });
});
