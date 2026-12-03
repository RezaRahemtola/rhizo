import request from "supertest";
import type { RequestHandler } from "express";
import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import type { UpstreamFn } from "../../src/gateway/upstream.js";
import { encodePaymentResponseHeader } from "@x402/core/http";
import { createApp } from "../../src/gateway/app.js";

const cfg = loadConfig({
  AGENT_PRIVATE_KEY: `0x${"11".repeat(32)}`,
  HEDERA_TESTNET_ACCOUNT: "0.0.1234",
});

const stubPayment: RequestHandler = (req, res, next) => {
  if (req.method === "POST" && req.header("x-test-paid") !== "1") {
    res.status(402).json({ error: "payment required" });
    return;
  }
  next();
};

const validBody = { model: "nvidia/nemotron-3-super-120b", messages: [{ role: "user", content: "hi" }] };

function build(
  upstream: UpstreamFn = vi.fn(async () => ({ status: 200, json: { choices: [{ message: { content: "ok" } }] } })),
) {
  const app = createApp({ cfg, upstream, payment: stubPayment, onSettled: () => {} });
  return { app, upstream };
}

describe("gateway app", () => {
  it("rejects unknown model with 400 before payment", async () => {
    const { app } = build();
    const res = await request(app).post("/v1/chat/completions").send({ ...validBody, model: "nope" });
    expect(res.status).toBe(400);
    expect(res.body.error.message).toContain("unknown model");
  });

  it("rejects streaming with 400", async () => {
    const { app } = build();
    const res = await request(app).post("/v1/chat/completions").send({ ...validBody, stream: true });
    expect(res.status).toBe(400);
    expect(res.body.error.message).toBe("streaming not supported yet");
  });

  it("returns 402 for an unpaid valid request", async () => {
    const { app, upstream } = build();
    const res = await request(app).post("/v1/chat/completions").send(validBody);
    expect(res.status).toBe(402);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("returns upstream JSON for a paid request", async () => {
    const { app, upstream } = build();
    const res = await request(app).post("/v1/chat/completions").set("x-test-paid", "1").send(validBody);
    expect(res.status).toBe(200);
    expect(res.body.choices[0].message.content).toBe("ok");
    expect(upstream).toHaveBeenCalledOnce();
  });

  it("maps upstream timeout to 504", async () => {
    const upstream: UpstreamFn = vi.fn(async () => {
      throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
    });
    const { app } = build(upstream);
    const res = await request(app).post("/v1/chat/completions").set("x-test-paid", "1").send(validBody);
    expect(res.status).toBe(504);
    expect(res.body.error.message).toBeTruthy();
  });

  it("maps upstream 500 to 502", async () => {
    const { app } = build(vi.fn(async () => ({ status: 500, json: { error: "boom" } })));
    const res = await request(app).post("/v1/chat/completions").set("x-test-paid", "1").send(validBody);
    expect(res.status).toBe(502);
  });

  it("lists the free models with pricing", async () => {
    const { app } = build();
    const res = await request(app).get("/v1/models");
    expect(res.status).toBe(200);
    expect(res.body.object).toBe("list");
    const ids = res.body.data.map((m: { id: string }) => m.id);
    expect(ids).toContain("nvidia/nemotron-3-super-120b");
    expect(ids).toContain("poolside/laguna-xs-2.1");
    expect(res.body.data.filter((m: { pricing?: unknown }) => m.pricing).length).toBeGreaterThanOrEqual(8);
  });

  it("serves /health", async () => {
    const { app } = build();
    expect((await request(app).get("/health")).status).toBe(200);
  });

  it("emits SettledPayment from the PAYMENT-RESPONSE header on finish", async () => {
    const settled = vi.fn();
    const payment: RequestHandler = (_req, res, next) => {
      res.setHeader(
        "PAYMENT-RESPONSE",
        encodePaymentResponseHeader({
          success: true,
          payer: "0.0.99",
          transaction: "0.0.99@1.2",
          network: "hedera:testnet",
        }),
      );
      next();
    };
    const upstream: UpstreamFn = async () => ({ status: 200, json: {} });
    const app = createApp({ cfg, upstream, payment, onSettled: settled });
    await request(app).post("/v1/chat/completions").send(validBody).expect(200);
    await vi.waitFor(() => expect(settled).toHaveBeenCalledOnce());
    expect(settled.mock.calls[0]![0]).toMatchObject({
      network: "testnet",
      payer: "0.0.99",
      txId: "0.0.99@1.2",
      amountAtomic: 2000n,
    });
    expect(settled.mock.calls[0]![0].requestId).toBeTruthy();
  });

  it("maps upstream 4xx to 502 with the upstream message", async () => {
    const { app } = build(vi.fn(async () => ({ status: 400, json: { error: { message: "bad prompt" } } })));
    const res = await request(app).post("/v1/chat/completions").set("x-test-paid", "1").send(validBody);
    expect(res.status).toBe(502);
    expect(res.body.error.message).toContain("bad prompt");
  });

  it("maps upstream 2xx with an unparseable body to 502", async () => {
    const { app } = build(vi.fn(async () => ({ status: 200, json: undefined })));
    const res = await request(app).post("/v1/chat/completions").set("x-test-paid", "1").send(validBody);
    expect(res.status).toBe(502);
  });

  describe("settlement listener", () => {
    const okUpstream: UpstreamFn = async () => ({ status: 200, json: {} });
    const withHeader = (value?: string): RequestHandler => (_req, res, next) => {
      if (value !== undefined) res.setHeader("PAYMENT-RESPONSE", value);
      next();
    };
    const good = encodePaymentResponseHeader({
      success: true,
      payer: "0.0.99",
      transaction: "0.0.99@1.2",
      network: "hedera:testnet",
    });

    it("stays silent on an upstream failure", async () => {
      const settled = vi.fn();
      const up: UpstreamFn = async () => ({ status: 500, json: {} });
      const app = createApp({ cfg, upstream: up, payment: withHeader(good), onSettled: settled });
      await request(app).post("/v1/chat/completions").send(validBody).expect(502);
      await new Promise((r) => setTimeout(r, 20));
      expect(settled).not.toHaveBeenCalled();
    });

    it("stays silent without a PAYMENT-RESPONSE header", async () => {
      const settled = vi.fn();
      const app = createApp({ cfg, upstream: okUpstream, payment: withHeader(), onSettled: settled });
      await request(app).post("/v1/chat/completions").send(validBody).expect(200);
      await new Promise((r) => setTimeout(r, 20));
      expect(settled).not.toHaveBeenCalled();
    });

    it("survives a malformed header", async () => {
      const settled = vi.fn();
      const err = vi.spyOn(console, "error").mockImplementation(() => {});
      const app = createApp({ cfg, upstream: okUpstream, payment: withHeader("%%%not-base64-json"), onSettled: settled });
      await request(app).post("/v1/chat/completions").send(validBody).expect(200);
      await vi.waitFor(() => expect(err).toHaveBeenCalled());
      expect(settled).not.toHaveBeenCalled();
      err.mockRestore();
    });

    it("survives onSettled throwing", async () => {
      const err = vi.spyOn(console, "error").mockImplementation(() => {});
      const onSettled = vi.fn(() => {
        throw new Error("db down");
      });
      const app = createApp({ cfg, upstream: okUpstream, payment: withHeader(good), onSettled });
      await request(app).post("/v1/chat/completions").send(validBody).expect(200);
      await vi.waitFor(() => expect(err).toHaveBeenCalled());
      expect(onSettled).toHaveBeenCalledOnce();
      err.mockRestore();
      await request(app).get("/health").expect(200);
    });
  });
});
