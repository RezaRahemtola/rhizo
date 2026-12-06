import { decodePaymentRequiredHeader, encodePaymentResponseHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import type { FacilitatorClient } from "@x402/core/server";
import type { RequestHandler } from "express";
import type { AddressInfo, Socket } from "node:net";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import { openDb } from "../../src/db/index.js";
import { recordFlatSale } from "../../src/db/sales.js";
import { createApp } from "../../src/gateway/app.js";
import type { SettledPayment } from "../../src/gateway/x402.js";
import { buildPaymentMiddleware } from "../../src/gateway/x402.js";
import type { UpstreamFn } from "../../src/gateway/upstream.js";

const cfg = loadConfig({
  AGENT_PRIVATE_KEY: `0x${"11".repeat(32)}`,
  ENABLED_NETWORKS: "testnet,mainnet",
  HEDERA_TESTNET_ACCOUNT: "0.0.1234",
  HEDERA_MAINNET_ACCOUNT: "0.0.5678",
});

const body = { model: "nvidia/nemotron-3-super-120b", messages: [{ role: "user", content: "hi" }] };

function stubFacilitator(network = "hedera:testnet"): FacilitatorClient {
  return {
    verify: vi.fn(async () => ({ isValid: true, payer: "0.0.9" })),
    settle: vi.fn(async () => ({ success: true, transaction: "0.0.9@7.7", network, payer: "0.0.9" })),
    getSupported: vi.fn(async () => ({
      kinds: [{ x402Version: 2, scheme: "exact", network, extra: { feePayer: "0.0.7" } }],
      extensions: [],
      signers: {},
    })),
  } as unknown as FacilitatorClient;
}

function books() {
  const db = openDb(":memory:");
  const onSettled = vi.fn((e: SettledPayment) => {
    recordFlatSale(db, {
      env: e.network,
      payer: e.payer,
      paidAtomic: e.amountAtomic,
      customerTx: e.txId,
      requestId: e.requestId,
      model: e.model,
      provider: e.provider,
      ...(e.note ? { note: e.note } : {}),
      owner: false,
    });
  });
  const sales = () => db.prepare(`SELECT * FROM ledger_entries WHERE kind IN ('sale', 'owner_sale')`).all() as Record<string, unknown>[];
  return { onSettled, sales };
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("flat sale booking", () => {
  async function setup(upstream: UpstreamFn) {
    const f = stubFacilitator();
    const payment = await buildPaymentMiddleware(cfg, { testnet: f, mainnet: stubFacilitator("hedera:mainnet") });
    payment.stop();
    const { onSettled, sales } = books();
    const app = createApp({ cfg, upstream, payment, onSettled });
    const required = await request(app).post("/v1/chat/completions").send(body);
    expect(required.status).toBe(402);
    const accepted = decodePaymentRequiredHeader(required.headers["payment-required"]!).accepts.find((a) => a.network === "hedera:testnet")!;
    const sig = encodePaymentSignatureHeader({ x402Version: 2, accepted, payload: { transaction: "t1" } } as never);
    return { app, f, onSettled, sales, sig };
  }

  it("books a settled payment whose client left before the handler answered", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const upstream = vi.fn(async () => {
      await gate;
      return { status: 200, json: { choices: [{ message: { content: "ok" } }] } };
    });
    const { app, f, onSettled, sales, sig } = await setup(upstream);
    const server = app.listen(0);
    const sockets: Socket[] = [];
    server.on("connection", (s) => sockets.push(s));
    try {
      const { port } = server.address() as AddressInfo;
      const abort = new AbortController();
      const pending = fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", "payment-signature": sig },
        body: JSON.stringify(body),
        signal: abort.signal,
      }).catch(() => undefined);
      await vi.waitFor(() => expect(upstream).toHaveBeenCalledOnce());
      abort.abort();
      await pending;
      await vi.waitFor(() => expect(sockets.every((s) => s.destroyed)).toBe(true));
      release();
      await vi.waitFor(() => expect(f.settle).toHaveBeenCalledOnce());
      await vi.waitFor(() => expect(sales()).toHaveLength(1));
      await new Promise((r) => setTimeout(r, 20));
      expect(onSettled).toHaveBeenCalledOnce();
      expect(sales()[0]).toMatchObject({ tx_id: "0.0.9@7.7", counterparty: "0.0.9", amount: "0.003000", model: body.model });
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it("books a settled payment exactly once when the client stays", async () => {
    const upstream = vi.fn(async () => ({ status: 200, json: { choices: [{ message: { content: "ok" } }] } }));
    const { app, f, onSettled, sales, sig } = await setup(upstream);
    await request(app).post("/v1/chat/completions").set("payment-signature", sig).send(body).expect(200);
    await new Promise((r) => setTimeout(r, 20));
    expect(f.settle).toHaveBeenCalledOnce();
    expect(onSettled).toHaveBeenCalledOnce();
    expect(sales()).toHaveLength(1);
  });

  it("books once when the response ends twice", async () => {
    const { onSettled, sales } = books();
    const header = encodePaymentResponseHeader({ success: true, payer: "0.0.9", transaction: "0.0.9@8.8", network: "hedera:testnet" });
    const payment: RequestHandler = (_req, res, next) => {
      res.setHeader("PAYMENT-RESPONSE", header);
      const end = res.end;
      res.end = function (this: typeof res, ...args: Parameters<typeof end>) {
        end.apply(this, args);
        return (end as (this: typeof res) => typeof res).call(this);
      } as typeof end;
      next();
    };
    const upstream: UpstreamFn = async () => ({ status: 200, json: { choices: [{ message: { content: "ok" } }] } });
    const app = createApp({ cfg, upstream, payment, onSettled });
    await request(app).post("/v1/chat/completions").send(body).expect(200);
    await new Promise((r) => setTimeout(r, 20));
    expect(onSettled).toHaveBeenCalledOnce();
    expect(sales()).toHaveLength(1);
  });
});
