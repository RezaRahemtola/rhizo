import request from "supertest";
import type { RequestHandler } from "express";
import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import type { UpstreamFn } from "../../src/gateway/upstream.js";
import { encodePaymentResponseHeader, encodePaymentSignatureHeader } from "@x402/core/http";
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

  it("accepts a free model served as another model by the upstream", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const upstream = vi.fn(async () => ({ status: 200, json: { model: "nvidia/other", choices: [{ message: { content: "ok" } }] } }));
    const { app } = build(upstream);
    const res = await request(app).post("/v1/chat/completions").set("x-test-paid", "1").send(validBody);
    expect(res.status).toBe(200);
    expect(res.body.model).toBe("nvidia/other");
  });

  it("passes through when upstream model matches", async () => {
    const upstream = vi.fn(async () => ({ status: 200, json: { model: validBody.model, choices: [{ message: { content: "ok" } }] } }));
    const { app } = build(upstream);
    const res = await request(app).post("/v1/chat/completions").set("x-test-paid", "1").send(validBody);
    expect(res.status).toBe(200);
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

  it("answers 429 with the upstream's Retry-After and no settlement for a rate limited free model", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const onSettled = vi.fn();
    const upstream: UpstreamFn = vi.fn(async () => ({ status: 429, json: { error: { message: "Free model capacity exhausted" } }, retryAfterSec: 30 }));
    const app = createApp({ cfg, upstream, payment: stubPayment, onSettled });
    const res = await request(app).post("/v1/chat/completions").set("x-test-paid", "1").send(validBody);
    expect(res.status).toBe(429);
    expect(res.headers["retry-after"]).toBe("30");
    expect(res.headers["payment-response"]).toBeUndefined();
    expect(res.body.error.type).toBe("rate_limit_exceeded");
    expect(onSettled).not.toHaveBeenCalled();
  });

  it("marks a model the upstream lists as unavailable in /v1/models, and keeps it listed", async () => {
    const { MODELS } = await import("../../src/gateway/models.js");
    const model = MODELS.find((m) => m.id === "poolside/laguna-xs-2.1")!;
    model.available = false;
    try {
      const { app } = build();
      const res = await request(app).get("/v1/models");
      const byId = new Map<string, any>(res.body.data.map((m: { id: string }) => [m.id, m]));
      expect(byId.get(model.id).rhizo.available).toBe(false);
      expect(byId.get("nvidia/nemotron-3-super-120b").rhizo.available).toBeUndefined();
    } finally {
      delete model.available;
    }
  });

  it("omits a delisted model from /v1/models and rejects requests for it before payment", async () => {
    const { MODELS } = await import("../../src/gateway/models.js");
    const model = MODELS.find((m) => m.id === "nvidia/nemotron-3-super-120b")!;
    model.delisted = true;
    try {
      const { app, upstream } = build();
      const ids = (await request(app).get("/v1/models")).body.data.map((m: { id: string }) => m.id);
      expect(ids).not.toContain(model.id);
      const res = await request(app).post("/v1/chat/completions").send(validBody);
      expect(res.status).toBe(404);
      expect(res.headers["payment-required"]).toBeUndefined();
      expect(res.body).toEqual({
        error: { message: `model ${model.id} is no longer offered by its provider`, type: "invalid_request_error", code: "model_not_found" },
      });
      expect(upstream).not.toHaveBeenCalled();
    } finally {
      delete model.delisted;
    }
  });

  it("lists the free models with pricing", async () => {
    const { app } = build();
    const res = await request(app).get("/v1/models");
    expect(res.status).toBe(200);
    expect(res.body.object).toBe("list");
    const ids = res.body.data.map((m: { id: string }) => m.id);
    expect(ids).toContain("nvidia/nemotron-3-super-120b");
    expect(ids).toContain("poolside/laguna-xs-2.1");
    expect(res.body.data.every((m: { pricing?: unknown }) => m.pricing)).toBe(true);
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
    const upstream: UpstreamFn = async () => ({ status: 200, json: { choices: [{ message: { content: "ok" } }] } });
    const app = createApp({ cfg, upstream, payment, onSettled: settled });
    await request(app).post("/v1/chat/completions").send(validBody).expect(200);
    await vi.waitFor(() => expect(settled).toHaveBeenCalledOnce());
    expect(settled.mock.calls[0]![0]).toMatchObject({
      network: "testnet",
      payer: "0.0.99",
      txId: "0.0.99@1.2",
      amountAtomic: 3000n,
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
    const okUpstream: UpstreamFn = async () => ({ status: 200, json: { choices: [{ message: { content: "ok" } }] } });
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
      const up: UpstreamFn = async () => ({ status: 500, json: { choices: [{ message: { content: "ok" } }] } });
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
      const logged = err.mock.calls.flat().join(" ");
      expect(logged).toContain("tx=0.0.99@1.2");
      expect(logged).toContain("payer=0.0.99");
      err.mockRestore();
      await request(app).get("/health").expect(200);
    });
  });
});

describe("request recorder", () => {
  const paid: RequestHandler = (_req, _res, next) => next();
  const mk = (upstream: UpstreamFn) => {
    const requests = { start: vi.fn(), finish: vi.fn() };
    const app = createApp({ cfg, upstream, payment: paid, onSettled: () => {}, requests });
    return { app, requests };
  };

  it("records a pending row then ok with usage tokens", async () => {
    const { app, requests } = mk(async () => ({
      status: 200,
      json: { usage: { prompt_tokens: 5, completion_tokens: 7 }, choices: [{ message: { content: "ok" } }] },
    }));
    await request(app).post("/v1/chat/completions").send(validBody).expect(200);
    expect(requests.start).toHaveBeenCalledOnce();
    expect(requests.start.mock.calls[0]![0]).toMatchObject({ model: "nvidia/nemotron-3-super-120b", priceAtomic: 3000n });
    expect(requests.finish).toHaveBeenCalledWith(requests.start.mock.calls[0]![0].id, {
      status: "ok",
      promptTokens: 5,
      completionTokens: 7,
    });
  });

  it("records upstream_error and timeout", async () => {
    const a = mk(async () => ({ status: 500, json: { choices: [{ message: { content: "ok" } }] } }));
    await request(a.app).post("/v1/chat/completions").send(validBody).expect(502);
    expect(a.requests.finish.mock.calls[0]![1]).toEqual({ status: "upstream_error" });
    const b = mk(async () => {
      throw Object.assign(new Error("t"), { name: "TimeoutError" });
    });
    await request(b.app).post("/v1/chat/completions").send(validBody).expect(504);
    expect(b.requests.finish.mock.calls[0]![1]).toEqual({ status: "timeout" });
  });

  it("does not record unpaid or invalid requests", async () => {
    const requests = { start: vi.fn(), finish: vi.fn() };
    const app = createApp({ cfg, upstream: async () => ({ status: 200, json: { choices: [{ message: { content: "ok" } }] } }), payment: stubPayment, onSettled: () => {}, requests });
    await request(app).post("/v1/chat/completions").send(validBody).expect(402);
    await request(app).post("/v1/chat/completions").send({ ...validBody, model: "nope" }).expect(400);
    expect(requests.start).not.toHaveBeenCalled();
  });

  it("keeps serving when the recorder throws", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const requests = {
      start: vi.fn(() => {
        throw new Error("db down");
      }),
      finish: vi.fn(),
    };
    const app = createApp({ cfg, upstream: async () => ({ status: 200, json: { choices: [{ message: { content: "ok" } }] } }), payment: paid, onSettled: () => {}, requests });
    await request(app).post("/v1/chat/completions").send(validBody).expect(200);
    err.mockRestore();
  });
});

describe("request env follows the paid network", () => {
  const both = loadConfig({
    AGENT_PRIVATE_KEY: `0x${"11".repeat(32)}`,
    ENABLED_NETWORKS: "testnet,mainnet",
    HEDERA_TESTNET_ACCOUNT: "0.0.1234",
    HEDERA_MAINNET_ACCOUNT: "0.0.5678",
  });
  const paid = (network: string) =>
    encodePaymentSignatureHeader({ x402Version: 2, accepted: { network }, payload: {} } as never);

  it.each([
    ["hedera:mainnet", "mainnet"],
    ["hedera:testnet", "testnet"],
  ])("records env for %s", async (network, env) => {
    const start = vi.fn();
    const upstream: UpstreamFn = vi.fn(async () => ({ status: 200, json: { choices: [{ message: { content: "ok" } }] } }));
    const app = createApp({
      cfg: both,
      upstream,
      payment: (_req, _res, next) => next(),
      onSettled: () => {},
      requests: { start, finish: () => {} },
    });
    await request(app).post("/v1/chat/completions").set("payment-signature", paid(network)).send(validBody);
    expect(start.mock.calls[0]![0].env).toBe(env);
  });
});

describe("flat price per network", () => {
  const both = loadConfig({
    AGENT_PRIVATE_KEY: `0x${"11".repeat(32)}`,
    ENABLED_NETWORKS: "testnet,mainnet",
    HEDERA_TESTNET_ACCOUNT: "0.0.1234",
    HEDERA_MAINNET_ACCOUNT: "0.0.5678",
  });
  it.each([
    ["testnet", 2000n],
    ["mainnet", 3000n],
  ] as const)("records a %s flat payment at its network price", async (env, amount) => {
    const settled = vi.fn();
    const payment: RequestHandler = (_req, res, next) => {
      res.setHeader(
        "PAYMENT-RESPONSE",
        encodePaymentResponseHeader({ success: true, payer: "0.0.99", transaction: "0.0.99@1.2", network: `hedera:${env}` }),
      );
      next();
    };
    const app = createApp({ cfg: both, upstream: async () => ({ status: 200, json: { choices: [{ message: { content: "ok" } }] } }), payment, onSettled: settled });
    const sig = encodePaymentSignatureHeader({ x402Version: 2, accepted: { network: `hedera:${env}`, amount: String(amount) }, payload: {} } as never);
    await request(app).post("/v1/chat/completions").set("payment-signature", sig).send(validBody).expect(200);
    await vi.waitFor(() => expect(settled).toHaveBeenCalledOnce());
    expect(settled.mock.calls[0]![0]).toMatchObject({
      network: env,
      amountAtomic: amount,
      model: "nvidia/nemotron-3-super-120b",
      provider: "blockrun",
    });
  });
});

describe("GET /api/tee", () => {
  it("serves the tee status only in TEE mode", async () => {
    const { clearTeeStatus, setTeeStatus } = await import("../../src/tee/state.js");
    const status = {
      status: "running" as const,
      identity: { evmAddress: "0x0000000000000000000000000000000000000001" as const, publicKeyHex: "0x04", bootedAt: "2026-12-05T00:00:00.000Z" },
      reportDataHex: "00".repeat(64),
    };
    setTeeStatus(status);
    expect((await request(build().app).get("/api/tee")).status).toBe(404);
    vi.stubEnv("TEE_MODE", "true");
    try {
      const res = await request(build().app).get("/api/tee");
      expect(res.status).toBe(200);
      expect(res.body).toEqual(status);

      const owner = "0x00000000000000000000000000000000000000aa";
      const teeCfg = { ...cfg, tee: { alephOwner: owner as `0x${string}`, alephApiBase: "https://api2.aleph.im", creditsUrl: "https://x" } };
      const teeApp = createApp({ cfg: teeCfg, upstream: vi.fn(), payment: stubPayment, onSettled: () => {} });
      expect((await request(teeApp).get("/api/tee")).body).toEqual({ ...status, alephOwner: owner });
    } finally {
      vi.unstubAllEnvs();
      clearTeeStatus();
    }
  });
});
