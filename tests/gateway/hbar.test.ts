import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import type { FacilitatorClient } from "@x402/core/server";
import { x402Client } from "@x402/fetch";
import { createClientHederaSigner, PrivateKey } from "@x402/hedera";
import { ExactHederaScheme } from "@x402/hedera/exact/client";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import { openDb } from "../../src/db/index.js";
import { listEntries, summary } from "../../src/db/ledger.js";
import { beginSale, finalizeSale, recordFlatSale, type SaleFinal, type SaleStart } from "../../src/db/sales.js";
import { createApp } from "../../src/gateway/app.js";
import {
  createHbarRateSource,
  formatHbar,
  refundTinybars,
  usdToTinybars,
  type HbarRate,
  type HbarRateSource,
} from "../../src/gateway/hbar.js";
import { FLAT_PRICE_ATOMIC, type ModelSpec } from "../../src/gateway/models.js";
import { buildPaymentMiddleware, USDC_ID } from "../../src/gateway/x402.js";
import { encodeLedger } from "../../src/hcs/encode.js";

// 30000 HBAR = 1443.94 USD, so 1 HBAR = 0.0481313... USD.
const RATE: HbarRate = { cents: 144394n, hbars: 30000n };

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("HBAR conversion", () => {
  it("converts atomic USD to tinybars at the rate plus 2%, rounded up", () => {
    // 3000 * 1e4 * 30000 * 10200 / (144394 * 1e4) = 6357604.88...
    expect(usdToTinybars(3000n, RATE)).toBe(6357605n);
    // 1 USD at 1 HBAR = 1 USD is 1.02 HBAR exactly.
    expect(usdToTinybars(1_000_000n, { cents: 100n, hbars: 1n })).toBe(102_000_000n);
    expect(usdToTinybars(1n, { cents: 100n, hbars: 1n })).toBe(102n);
  });

  it("refunds a USD share of an HBAR payment at the payment's ratio, rounded down", () => {
    expect(refundTinybars(4272n, 9272n, 1_000_000n)).toBe(460742n);
    expect(refundTinybars(9272n, 9272n, 1_000_001n)).toBe(1_000_001n);
    expect(refundTinybars(0n, 9272n, 1_000_000n)).toBe(0n);
  });

  it("formats tinybars with 8 decimals", () => {
    expect(formatHbar(6357605n)).toBe("0.06357605");
    expect(formatHbar(123_456_789_000n)).toBe("1234.56789000");
  });
});

describe("HBAR rate source", () => {
  const ok = (cents: unknown, hbars: unknown) =>
    vi.fn(async () => new Response(JSON.stringify({ current_rate: { cent_equivalent: cents, hbar_equivalent: hbars } })));

  it("caches the mirror rate for the TTL, then refetches", async () => {
    let t = 0;
    const fetch = ok(144394, 30000);
    const src = createHbarRateSource({ fetch: fetch as never, ttlMs: 60_000, now: () => t });
    expect(await src.get()).toEqual(RATE);
    t = 59_000;
    expect(await src.get()).toEqual(RATE);
    expect(fetch).toHaveBeenCalledOnce();
    t = 61_000;
    await src.get();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("returns nothing on a failed fetch or a zero rate, and drops the cached rate", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    let t = 0;
    let fail = false;
    const fetch = vi.fn(async () => {
      if (fail) throw new Error("down");
      return new Response(JSON.stringify({ current_rate: { cent_equivalent: 144394, hbar_equivalent: 30000 } }));
    });
    const src = createHbarRateSource({ fetch: fetch as never, ttlMs: 1000, now: () => t });
    expect(await src.get()).toEqual(RATE);
    fail = true;
    t = 1500;
    expect(await src.get()).toBeUndefined();
    expect(src.peek()).toBeUndefined();
    // Backs off after a failure instead of fetching on every request.
    fail = false;
    t = 5000;
    expect(await src.get()).toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(2);
    t = 12_000;
    expect(await src.get()).toEqual(RATE);
    const zero = createHbarRateSource({ fetch: ok(0, 30000) as never });
    expect(await zero.get()).toBeUndefined();
    const status = createHbarRateSource({ fetch: vi.fn(async () => new Response("no", { status: 500 })) as never });
    expect(await status.get()).toBeUndefined();
  });
});

const cfg = loadConfig({
  AGENT_PRIVATE_KEY: `0x${"11".repeat(32)}`,
  ENABLED_NETWORKS: "testnet,mainnet",
  HEDERA_TESTNET_ACCOUNT: "0.0.1234",
  HEDERA_MAINNET_ACCOUNT: "0.0.5678",
});

function stubFacilitator(network: string): FacilitatorClient {
  return {
    verify: vi.fn(async () => ({ isValid: true })),
    settle: vi.fn(async () => ({ success: true, transaction: "0.0.1@1.2", network, payer: "0.0.9" })),
    getSupported: vi.fn(async () => ({
      kinds: [{ x402Version: 2, scheme: "exact", network, extra: { feePayer: "0.0.7" } }],
      extensions: [],
      signers: {},
    })),
  } as unknown as FacilitatorClient;
}

const fixedRate = (rate: HbarRate | undefined): HbarRateSource => ({ get: vi.fn(async () => rate), peek: () => rate });

const METERED_USD = 9272n;
const quote = Object.assign(
  async (_b: unknown, m: ModelSpec, env: "testnet" | "mainnet") => (m.billing === "metered" ? METERED_USD : FLAT_PRICE_ATOMIC[env]),
  { invalidate: () => {} },
);
const free = { model: "nvidia/nemotron-3-super-120b", messages: [{ role: "user", content: "hi" }] };
const metered = { model: "anthropic/claude-haiku-4.5", messages: [{ role: "user", content: "hi" }] };

async function setup(rate: HbarRate | undefined) {
  const db = openDb(":memory:");
  const f = { testnet: stubFacilitator("hedera:testnet"), mainnet: stubFacilitator("hedera:mainnet") };
  const payment = await buildPaymentMiddleware(cfg, f, quote, fixedRate(rate));
  payment.stop();
  const onSettled = vi.fn((e) =>
    recordFlatSale(db, {
      env: e.network,
      payer: e.payer,
      paidAtomic: e.amountAtomic,
      ...(e.asset === "HBAR" ? { asset: "HBAR" as const, paidNativeAtomic: e.nativeAtomic } : {}),
      customerTx: e.txId,
      requestId: e.requestId,
      model: e.model,
      provider: e.provider,
      owner: false,
    }),
  );
  const sendRefund = vi.fn(async () => "0.0.5678@1.1");
  const upstream = vi.fn(async (m: ModelSpec, _b: unknown, _o?: unknown) => ({
    status: 200,
    json: m.billing === "metered" ? { model: "claude-haiku-4-5-20251001", choices: [{ message: { content: "ok" } }] } : { choices: [{ message: { content: "ok" } }] },
    payment: { scheme: "upto" as const, authorizedAtomic: 6272n, settledAtomic: 2000n, transaction: "0xabc", payTo: "0xbr" },
  }));
  const sales = {
    begin: (s: Omit<SaleStart, "owner">) => beginSale(db, { ...s, owner: false }),
    finalize: (id: number, fin: SaleFinal) => finalizeSale(db, id, fin),
  };
  const app = createApp({ cfg, upstream, payment, onSettled, quote, sales, sendRefund });
  return { app, db, onSettled, sendRefund, upstream };
}

async function paymentRequired(app: Awaited<ReturnType<typeof setup>>["app"], body: object) {
  const res = await request(app).post("/v1/chat/completions").send(body);
  expect(res.status).toBe(402);
  return decodePaymentRequiredHeader(res.headers["payment-required"]!);
}

const pay = (app: Awaited<ReturnType<typeof setup>>["app"], accepted: unknown, body: object) =>
  request(app)
    .post("/v1/chat/completions")
    .set("payment-signature", encodePaymentSignatureHeader({ x402Version: 2, accepted, payload: { transaction: "t1" } } as never))
    .send(body);

describe("HBAR offers", () => {
  it("lists every USDC offer first, then HBAR at the converted price with its USD price in extra", async () => {
    const { app } = await setup(RATE);
    const accepts = (await paymentRequired(app, free)).accepts;
    expect(accepts.map((a) => [a.network, a.asset])).toEqual([
      ["hedera:testnet", USDC_ID.testnet],
      ["hedera:mainnet", USDC_ID.mainnet],
      ["hedera:testnet", "0.0.0"],
      ["hedera:mainnet", "0.0.0"],
    ]);
    expect(accepts[3]).toMatchObject({ amount: usdToTinybars(3000n, RATE).toString(), payTo: "0.0.5678", extra: { usdAtomic: "3000" } });
    expect(accepts[1]).toMatchObject({ amount: "3000" });
    expect(accepts[1]!.extra?.usdAtomic).toBeUndefined();
  });

  it("offers USDC only when the rate is unavailable", async () => {
    const { app } = await setup(undefined);
    const accepts = (await paymentRequired(app, free)).accepts;
    expect(accepts.map((a) => a.asset)).toEqual([USDC_ID.testnet, USDC_ID.mainnet]);
  });

  it("a default x402 client pays USDC; opting in to HBAR makes it pay HBAR", async () => {
    const { app } = await setup(RATE);
    const required = await paymentRequired(app, free);
    const signer = createClientHederaSigner("0.0.4242", PrivateKey.generateECDSA(), { network: "hedera:mainnet" });
    const client = () => new x402Client().register("hedera:mainnet", new ExactHederaScheme(signer));
    const usdc = await client().createPaymentPayload(required);
    expect(usdc.accepted).toMatchObject({ network: "hedera:mainnet", asset: USDC_ID.mainnet });
    // Default spend controls only allow default assets (USDC), so a policy alone is not enough.
    await expect(client().registerPolicy((_v, reqs) => reqs.filter((r) => r.asset === "0.0.0")).createPaymentPayload(required)).rejects.toThrow();
    const hbar = await client()
      .setSpendControls({ allowedAssets: [{ network: "hedera:mainnet", asset: "0.0.0", maxAmountPerPayment: "2000000000" }] })
      .registerPolicy((_v, reqs) => reqs.filter((r) => r.asset === "0.0.0"))
      .createPaymentPayload(required);
    // Allowing HBAR without the policy still pays the first offer, USDC.
    const allowed = await client()
      .setSpendControls({ allowedAssets: [{ network: "hedera:mainnet", asset: "0.0.0" }] })
      .createPaymentPayload(required);
    expect(allowed.accepted.asset).toBe(USDC_ID.mainnet);
    expect(hbar.accepted).toMatchObject({ network: "hedera:mainnet", asset: "0.0.0", extra: { usdAtomic: "3000" } });
  });

  it("records a flat HBAR sale in tinybars with its USD value", async () => {
    const { app, db, onSettled } = await setup(RATE);
    const accepted = (await paymentRequired(app, free)).accepts.find((a) => a.asset === "0.0.0" && a.network === "hedera:mainnet")!;
    expect((await pay(app, accepted, free)).status).toBe(200);
    const tinybars = usdToTinybars(3000n, RATE);
    expect(onSettled).toHaveBeenCalledWith(expect.objectContaining({ asset: "HBAR", nativeAtomic: tinybars, amountAtomic: 3000n }));
    const [row] = listEntries(db, "mainnet", 10, 0);
    expect(row).toMatchObject({ kind: "sale", asset: "HBAR", amount: formatHbar(tinybars), paidUsd: "0.003000", usdValue: 0.003, refundAmount: "0.00000000" });
    expect(summary(db, "mainnet").revenueUsd).toBe(0.003);
  });

  it("refunds a metered HBAR payment in tinybars at the payment's rate and keeps the ledger in USD", async () => {
    const { app, db, sendRefund, upstream } = await setup(RATE);
    const accepted = (await paymentRequired(app, metered)).accepts.find((a) => a.asset === "0.0.0")!;
    const paidTinybars = usdToTinybars(METERED_USD, RATE);
    expect(accepted).toMatchObject({ network: "hedera:mainnet", amount: paidTinybars.toString(), extra: { paymentFlow: "upfront", usdAtomic: "9272" } });
    const res = await pay(app, accepted, metered);
    expect(res.status).toBe(200);
    // Upstream ceiling stays the USD one; price(2000) = 5000, so 4272 of 9272 USD is refunded.
    expect(upstream.mock.calls[0]![2]).toMatchObject({ maxPaymentAtomic: 6272n });
    const refund = refundTinybars(4272n, METERED_USD, paidTinybars);
    expect(sendRefund).toHaveBeenCalledWith("mainnet", "0.0.9", refund, "HBAR");
    expect(res.headers["x-rhizo-refund-amount"]).toBe(refund.toString());
    expect(res.headers["x-rhizo-refund-asset"]).toBe("HBAR");
    const [row] = listEntries(db, "mainnet", 10, 0);
    expect(row).toMatchObject({
      asset: "HBAR",
      amount: formatHbar(paidTinybars),
      paidUsd: "0.009272",
      usdValue: 0.005,
      upstreamCost: "0.002000",
      refundAmount: formatHbar(refund),
      margin: "0.003000",
      saleStatus: "final",
    });
    const msg = JSON.parse(encodeLedger(row!));
    expect(msg).toMatchObject({ asset: "HBAR", usd: "0.009272", paid: formatHbar(paidTinybars), rf: formatHbar(refund), net: "0.003000" });
    expect(summary(db, "mainnet")).toMatchObject({ revenueUsd: 0.005, costsUsd: 0.002 });
  });

  it("keeps USDC refunds in USDC and USDC HCS messages without asset fields", async () => {
    const { app, db, sendRefund } = await setup(RATE);
    const accepted = (await paymentRequired(app, metered)).accepts.find((a) => a.asset === USDC_ID.mainnet)!;
    expect((await pay(app, accepted, metered)).status).toBe(200);
    expect(sendRefund).toHaveBeenCalledWith("mainnet", "0.0.9", 4272n);
    const [row] = listEntries(db, "mainnet", 10, 0);
    expect(row).toMatchObject({ asset: "USDC", amount: "0.009272", refundAmount: "0.004272" });
    const msg = JSON.parse(encodeLedger(row!));
    expect(msg.asset).toBeUndefined();
    expect(msg.usd).toBeUndefined();
  });
});
