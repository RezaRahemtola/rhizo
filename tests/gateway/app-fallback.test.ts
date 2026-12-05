import { encodePaymentResponseHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import type { RequestHandler } from "express";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import { openDb } from "../../src/db/index.js";
import { listEntries } from "../../src/db/ledger.js";
import { recordFlatSale } from "../../src/db/sales.js";
import { createApp } from "../../src/gateway/app.js";
import { FREE_FALLBACK_ORDER, MODELS, type ModelSpec } from "../../src/gateway/models.js";
import type { UpstreamFn, UpstreamResult } from "../../src/gateway/upstream.js";
import { rememberVerifiedPayer, takeVerifiedPayer, type SettledPayment } from "../../src/gateway/x402.js";

const cfg = loadConfig({
  AGENT_PRIVATE_KEY: `0x${"11".repeat(32)}`,
  HEDERA_TESTNET_ACCOUNT: "0.0.1234",
});

const SUPER = "nvidia/nemotron-3-super-120b";
const BOLT = "nvidia/nemotron-3.5-bolt";
const LAGUNA = "poolside/laguna-xs-2.1";
const MINIMAX = "nvidia/minimax-m3.1-flash";
// Outside the catalog: BlockRun serves it for saturated free models.
const NANO = "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning";
const body = { model: SUPER, messages: [{ role: "user", content: "hi" }] };

const answer = (m: ModelSpec): UpstreamResult => ({ status: 200, json: { model: m.upstreamId, choices: [{ message: { content: `from ${m.id}` } }] } });
const limited = (retryAfterSec?: number): UpstreamResult => ({
  status: 429,
  json: { error: { message: "Free model capacity exhausted" } },
  ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
});

// Answers per model id; unlisted models answer 200.
function upstreamBy(results: Record<string, UpstreamResult>) {
  return vi.fn<UpstreamFn>(async (m) => results[m.id] ?? answer(m));
}

const settledHeader = encodePaymentResponseHeader({ success: true, payer: "0.0.99", transaction: "0.0.99@1.2", network: "hedera:testnet" });
const settling: RequestHandler = (_req, res, next) => {
  res.setHeader("PAYMENT-RESPONSE", settledHeader);
  next();
};

function build(upstream: UpstreamFn, payer = "0.0.99") {
  const onSettled = vi.fn<(e: SettledPayment) => void>();
  const requests = { start: vi.fn(), finish: vi.fn() };
  const app = createApp({ cfg, upstream, payment: settling, onSettled, requests, takeVerifiedPayer: () => payer });
  return { app, onSettled, requests };
}

const called = (up: ReturnType<typeof upstreamBy>) => up.mock.calls.map((c) => c[0].id);

afterEach(() => vi.restoreAllMocks());

describe("free model fallback", () => {
  it("serves a rate limited free model with the first other free model, saying which", async () => {
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const up = upstreamBy({ [SUPER]: limited(30) });
    const { app, onSettled, requests } = build(up);
    const res = await request(app).post("/v1/chat/completions").send(body).expect(200);
    expect(called(up)).toEqual([SUPER, BOLT]);
    expect(res.body.model).toBe(BOLT);
    expect(res.body.choices[0].message.content).toBe(`from ${BOLT}`);
    expect(res.headers["x-rhizo-requested-model"]).toBe(SUPER);
    expect(res.headers["x-rhizo-served-model"]).toBe(BOLT);
    expect(res.headers["retry-after"]).toBeUndefined();
    const id = requests.start.mock.calls[0]![0].id;
    expect(requests.start.mock.calls[0]![0]).toMatchObject({ model: SUPER, priceAtomic: 3000n });
    expect(requests.finish).toHaveBeenCalledWith(id, expect.objectContaining({ status: "ok", model: BOLT }));
    expect(log).toHaveBeenCalledWith(`level=warn [upstream] ${SUPER} rate limited, served by ${BOLT} request=${id} payer=0.0.99`);
    await vi.waitFor(() => expect(onSettled).toHaveBeenCalledOnce());
    expect(onSettled.mock.calls[0]![0]).toMatchObject({ model: BOLT, provider: "blockrun", amountAtomic: 3000n, note: `fallback from ${SUPER}` });
  });

  it("does not mark a request served by the requested model", async () => {
    const up = upstreamBy({});
    const { app, onSettled } = build(up);
    const res = await request(app).post("/v1/chat/completions").send(body).expect(200);
    expect(called(up)).toEqual([SUPER]);
    expect(res.headers["x-rhizo-served-model"]).toBeUndefined();
    expect(res.headers["x-rhizo-requested-model"]).toBeUndefined();
    await vi.waitFor(() => expect(onSettled).toHaveBeenCalledOnce());
    expect(onSettled.mock.calls[0]![0].model).toBe(SUPER);
    expect(onSettled.mock.calls[0]![0].note).toBeUndefined();
  });

  it("skips models that do not support what the request uses", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const noTools = MODELS.find((m) => m.id === BOLT)!;
    const params = noTools.supportedParameters;
    noTools.supportedParameters = params.filter((p) => p !== "tools" && p !== "tool_choice");
    try {
      const up = upstreamBy({ [SUPER]: limited() });
      const tools = [{ type: "function", function: { name: "f", parameters: { type: "object" } } }];
      const res = await request(build(up).app).post("/v1/chat/completions").send({ ...body, tools }).expect(200);
      expect(called(up)).toEqual([SUPER, LAGUNA]);
      expect(res.body.model).toBe(LAGUNA);
    } finally {
      noTools.supportedParameters = params;
    }
  });

  it("skips text-only models for a request with image input", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const imageCapable = FREE_FALLBACK_ORDER.filter((id) => MODELS.find((m) => m.id === id)!.inputModalities?.includes("image"));
    const up = upstreamBy(Object.fromEntries(imageCapable.map((id) => [id, limited()])));
    const messages = [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://example.com/a.png" } }] }];
    await request(build(up).app).post("/v1/chat/completions").send({ ...body, messages }).expect(429);
    expect(called(up)).toEqual(imageCapable.includes(SUPER) ? [SUPER, ...imageCapable.filter((id) => id !== SUPER)] : imageCapable);
  });

  it("answers 429 with the largest Retry-After when every free model is rate limited", async () => {
    const err = vi.spyOn(console, "warn").mockImplementation(() => {});
    const up = upstreamBy({ ...Object.fromEntries(FREE_FALLBACK_ORDER.map((id) => [id, limited()])), [SUPER]: limited(10), [BOLT]: limited(45), [MINIMAX]: limited(20) });
    const { app, onSettled, requests } = build(up);
    const res = await request(app).post("/v1/chat/completions").send(body).expect(429);
    expect(called(up)).toEqual([SUPER, ...FREE_FALLBACK_ORDER.filter((id) => id !== SUPER)]);
    expect(res.headers["retry-after"]).toBe("45");
    expect(res.body.error.type).toBe("rate_limit_exceeded");
    expect(res.headers["x-rhizo-served-model"]).toBeUndefined();
    expect(requests.finish.mock.calls[0]![1]).toEqual({ status: "upstream_error" });
    const id = requests.start.mock.calls[0]![0].id;
    expect(err).toHaveBeenCalledWith(`level=warn [upstream] ${SUPER} request=${id} payer=0.0.99 rate limited, retry after 10s`);
    expect(err).toHaveBeenCalledWith(`level=warn [upstream] ${LAGUNA} request=${id} payer=0.0.99 rate limited, retry after unspecifieds`);
    await new Promise((r) => setTimeout(r, 20));
    expect(onSettled).not.toHaveBeenCalled();
  });

  it("stops at a fallback failure that is not a rate limit and answers it as is", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const up = upstreamBy({ [SUPER]: limited(30), [BOLT]: { status: 500, json: { error: "boom" } } });
    const res = await request(build(up).app).post("/v1/chat/completions").send(body).expect(502);
    expect(called(up)).toEqual([SUPER, BOLT]);
    expect(res.body.error.message).toContain("boom");
    expect(res.headers["retry-after"]).toBeUndefined();
  });

  it("does not fall back on a failure that is not a rate limit", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const up = upstreamBy({ [SUPER]: { status: 500, json: { error: "boom" } } });
    await request(build(up).app).post("/v1/chat/completions").send(body).expect(502);
    expect(called(up)).toEqual([SUPER]);
  });

  it("reports the model that answered when the upstream substituted the fallback", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const up = upstreamBy({ [SUPER]: limited(), [BOLT]: { status: 200, json: { model: NANO, choices: [{ message: { content: "ok" } }] } } });
    const { app, onSettled } = build(up);
    const res = await request(app).post("/v1/chat/completions").send(body).expect(200);
    expect(res.body.model).toBe(NANO);
    expect(res.headers["x-rhizo-served-model"]).toBe(NANO);
    await vi.waitFor(() => expect(onSettled).toHaveBeenCalledOnce());
    expect(onSettled.mock.calls[0]![0]).toMatchObject({ model: NANO, note: `fallback from ${SUPER}` });
  });

  it("excludes delisted models", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const bolt = MODELS.find((m) => m.id === BOLT)!;
    bolt.delisted = true;
    try {
      const up = upstreamBy({ [SUPER]: limited() });
      const res = await request(build(up).app).post("/v1/chat/completions").send(body).expect(200);
      expect(called(up)).toEqual([SUPER, LAGUNA]);
      expect(res.body.model).toBe(LAGUNA);
    } finally {
      delete bolt.delisted;
    }
  });

  it("logs payer=unknown when no verified payer is known", async () => {
    const err = vi.spyOn(console, "warn").mockImplementation(() => {});
    const up = upstreamBy(Object.fromEntries(FREE_FALLBACK_ORDER.map((id) => [id, limited()])));
    const app = createApp({ cfg, upstream: up, payment: settling, onSettled: () => {}, takeVerifiedPayer: () => undefined });
    await request(app).post("/v1/chat/completions").send(body).expect(429);
    expect(err).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`^level=warn \\[upstream\\] ${SUPER} request=\\S+ payer=unknown rate limited`)));
  });

  it("reads the verified payer from the payment signature", async () => {
    const err = vi.spyOn(console, "warn").mockImplementation(() => {});
    const payload = { transaction: "verified-payer-test" };
    rememberVerifiedPayer(payload, "0.0.4242");
    const signature = encodePaymentSignatureHeader({ x402Version: 2, accepted: { network: "hedera:testnet", amount: "3000" }, payload } as never);
    const up = upstreamBy(Object.fromEntries(FREE_FALLBACK_ORDER.map((id) => [id, limited()])));
    const app = createApp({ cfg, upstream: up, payment: settling, onSettled: () => {} });
    await request(app).post("/v1/chat/completions").set("payment-signature", signature).send(body).expect(429);
    expect(err).toHaveBeenCalledWith(expect.stringContaining(`${SUPER} request=`));
    expect(err).toHaveBeenCalledWith(expect.stringMatching(/payer=0\.0\.4242 rate limited/));
    // Taken once.
    expect(takeVerifiedPayer(signature)).toBeUndefined();
  });
});

describe("upstream substitution", () => {
  it("accepts a free model answered by another model, saying which", async () => {
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    const up = upstreamBy({ [SUPER]: { status: 200, json: { model: NANO, choices: [{ message: { content: "ok" } }] } } });
    const { app, onSettled, requests } = build(up);
    const res = await request(app).post("/v1/chat/completions").send(body).expect(200);
    expect(called(up)).toEqual([SUPER]);
    expect(res.body.model).toBe(NANO);
    expect(res.headers["x-rhizo-requested-model"]).toBe(SUPER);
    expect(res.headers["x-rhizo-served-model"]).toBe(NANO);
    const id = requests.start.mock.calls[0]![0].id;
    expect(requests.finish).toHaveBeenCalledWith(id, expect.objectContaining({ status: "ok", model: NANO }));
    expect(log).toHaveBeenCalledWith(`level=warn [upstream] ${SUPER} request=${id} payer=0.0.99 substituted by upstream with ${NANO}`);
    await vi.waitFor(() => expect(onSettled).toHaveBeenCalledOnce());
    expect(onSettled.mock.calls[0]![0]).toMatchObject({
      model: NANO,
      provider: "blockrun",
      amountAtomic: 3000n,
      note: `served by upstream substitution for ${SUPER}`,
    });
  });
});

describe("substituted model id", () => {
  it.each([["a space", "nano model"], ["a newline", "nano\nmodel"], ["101 chars", "a".repeat(101)]])("refuses an id with %s", async (_, served) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const up = upstreamBy({ [SUPER]: { status: 200, json: { model: served, choices: [{ message: { content: "ok" } }] } } });
    const { app } = build(up);
    const res = await request(app).post("/v1/chat/completions").send(body).expect(502);
    expect(res.headers["x-rhizo-served-model"]).toBeUndefined();
    expect(res.body.error.message).toBe("upstream served a different model");
  });

  it("accepts a plain id of 100 chars", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const id = `x/${"a".repeat(98)}`;
    const up = upstreamBy({ [SUPER]: { status: 200, json: { model: id, choices: [{ message: { content: "ok" } }] } } });
    const { app } = build(up);
    const res = await request(app).post("/v1/chat/completions").send(body).expect(200);
    expect(res.headers["x-rhizo-served-model"]).toBe(id);
  });
});

describe("fallback sale row", () => {
  it("records the served model and the requested one in the note", () => {
    const db = openDb(":memory:");
    recordFlatSale(db, {
      env: "testnet",
      payer: "0.0.99",
      paidAtomic: 3000n,
      customerTx: "0.0.99@1.2",
      requestId: "r1",
      model: BOLT,
      provider: "blockrun",
      owner: false,
      note: `fallback from ${SUPER}`,
    });
    const [row] = listEntries(db, "testnet", 10, 0);
    expect(row).toMatchObject({ kind: "sale", model: BOLT, note: `fallback from ${SUPER}` });
  });

  it("keeps the owner payment note first", () => {
    const db = openDb(":memory:");
    recordFlatSale(db, {
      env: "testnet",
      payer: "0.0.99",
      paidAtomic: 3000n,
      customerTx: "0.0.99@1.3",
      requestId: "r2",
      model: BOLT,
      provider: "blockrun",
      owner: true,
      note: `fallback from ${SUPER}`,
    });
    const [row] = listEntries(db, "testnet", 10, 0);
    expect(row!.note).toMatch(/^owner payment.*; fallback from /);
  });
});
