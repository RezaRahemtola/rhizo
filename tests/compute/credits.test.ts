import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import type { FacilitatorClient } from "@x402/core/server";
import { AccountId, PrivateKey, Timestamp, TransactionId, TransferTransaction } from "@hiero-ledger/sdk";
import type { AddressInfo } from "node:net";
import request from "supertest";
import { getAddress } from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PaidFetch } from "../../src/base/x402client.js";
import { loadConfig, type Config } from "../../src/config.js";
import { openDb } from "../../src/db/index.js";
import { recordFlatSale, recordUpstreamLoss } from "../../src/db/sales.js";
import { summary } from "../../src/db/ledger.js";
import { pnlSeries } from "../../src/dashboard/pnl.js";
import { createBaseBalanceReader, type BaseBalanceReader } from "../../src/base/balance.js";
import { createApp } from "../../src/gateway/app.js";
import { DEFAULT_LIMITS } from "../../src/agent/guards.js";
import { createBaseUpkeep } from "../../src/base/upkeep.js";
import { HBAR_ASSET, type HbarRate } from "../../src/gateway/hbar.js";
import { buildPaymentMiddleware, USD_EXTRA, type SettledPayment } from "../../src/gateway/x402.js";

const MIXED = getAddress("0x238224c744f4b90b4494516e074d2676ecfc6803");
const LIBERTAI_PAY_TO = "0xLibertAiPayTo";
const CREDITS_URL = "https://libertai.test/libertai/aleph-credits";

const config = (networks: string): Config =>
  loadConfig({
    AGENT_PRIVATE_KEY: `0x${"11".repeat(32)}`,
    ENABLED_NETWORKS: networks,
    HEDERA_TESTNET_ACCOUNT: "0.0.1234",
    HEDERA_MAINNET_ACCOUNT: "0.0.5678",
    LIBERTAI_CREDITS_URL: CREDITS_URL,
    ALEPH_API_BASE: "https://aleph.test",
  });

function stubFacilitator(network: string): FacilitatorClient {
  return {
    verify: vi.fn(async () => ({ isValid: true, payer: "0.0.9" })),
    settle: vi.fn(async () => ({ success: true, transaction: "0.0.9@1.2", network, payer: "0.0.9" })),
    getSupported: vi.fn(async () => ({
      kinds: [{ x402Version: 2, scheme: "exact", network, extra: { feePayer: "0.0.7" } }],
      extensions: [],
      signers: {},
    })),
  } as unknown as FacilitatorClient;
}

type Libertai = (url: string, body: { address: string; amount: number }, signal?: AbortSignal) => Promise<{ res: Response; settled?: { amountAtomic: bigint; transaction?: string } }>;

const okLibertai: Libertai = async (_url, body) => ({
  res: Response.json({ item_hash: "hash1" }),
  settled: { amountAtomic: BigInt(Math.round(body.amount * 1e6)) },
});

/** A fake x402 Base client: `libertai` stands for the paid LibertAI call; payTo is "signed" once called. */
function fakeCreditsFetch(libertai: Libertai) {
  const calls: { maxAtomic: bigint; url: string; body: { address: string; amount: number } }[] = [];
  const factory = (maxAtomic: bigint): PaidFetch => {
    let payment: { amountAtomic: bigint; transaction?: string; payTo?: string } | undefined;
    let signed: string | undefined;
    const pf = (async (input: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      calls.push({ maxAtomic, url: String(input), body });
      signed = LIBERTAI_PAY_TO;
      const out = await libertai(String(input), body, init?.signal ?? undefined);
      if (out.settled) payment = { ...out.settled, payTo: LIBERTAI_PAY_TO };
      return out.res;
    }) as PaidFetch;
    pf.takePayment = () => {
      const p = payment;
      payment = undefined;
      return p;
    };
    pf.signedPayTo = () => signed;
    return pf;
  };
  return { factory, calls };
}

const RATE: HbarRate = { cents: 10n, hbars: 1n };

async function setup(
  opts: { networks?: string; libertai?: Libertai; usdc?: string | null; timeoutMs?: number; baseBalance?: BaseBalanceReader; db?: ReturnType<typeof openDb>; topUpBase?: (o: { needUsd: number }) => Promise<unknown> } = {},
) {
  const cfg = config(opts.networks ?? "mainnet");
  const f = { testnet: stubFacilitator("hedera:testnet"), mainnet: stubFacilitator("hedera:mainnet") };
  const hbar = { get: async () => RATE, peek: () => RATE };
  const payment = await buildPaymentMiddleware(cfg, f, undefined, hbar);
  payment.stop();
  const db = opts.db ?? openDb(":memory:");
  const settled: SettledPayment[] = [];
  const onSettled = vi.fn((e: SettledPayment) => {
    settled.push(e);
    recordFlatSale(
      db,
      {
        env: e.network,
        payer: e.payer,
        paidAtomic: e.amountAtomic,
        ...(e.asset === "HBAR" ? { asset: "HBAR" as const, paidNativeAtomic: e.nativeAtomic } : {}),
        customerTx: e.txId,
        requestId: e.requestId,
        model: e.model,
        provider: e.provider,
        owner: false,
      },
      e.upstream,
    );
  });
  const balance = { usdc: opts.usdc === undefined ? "100" : opts.usdc };
  const credits = fakeCreditsFetch(opts.libertai ?? okLibertai);
  const app = createApp({
    cfg,
    db,
    upstream: vi.fn(),
    payment,
    onSettled,
    onCreditLoss: (e) => {
      recordUpstreamLoss(db, e);
    },
    baseBalance: opts.baseBalance ?? { get: async () => ({ address: "0xbase", usdc: balance.usdc, eth: "1", explorerUrl: "" }) },
    creditsFetch: credits.factory,
    creditTimeoutMs: opts.timeoutMs ?? 2000,
    topUpBase: opts.topUpBase,
  });
  return { app, f, db, onSettled, settled, credits, balance };
}

type App = Awaited<ReturnType<typeof setup>>["app"];

async function challenge(app: App, body: unknown) {
  const res = await request(app).post("/compute/credits").send(body as object);
  expect(res.status).toBe(402);
  return decodePaymentRequiredHeader(res.headers["payment-required"]!).accepts;
}

let nonce = 0;
/** A frozen USDC transfer from payer to Rhizo's mainnet account, base64 like an x402 Hedera payload; validStart is unique per call. */
function hederaTx(payer: string | AccountId = "0.0.9"): string {
  const tx = new TransferTransaction()
    .setTransactionId(TransactionId.withValidStart(AccountId.fromString("0.0.7"), new Timestamp(1_700_000_000, nonce++)))
    .setNodeAccountIds([new AccountId(3)])
    .addTokenTransfer("0.0.456858", payer, -1_050_000)
    .addTokenTransfer("0.0.456858", "0.0.5678", 1_050_000)
    .freeze();
  return Buffer.from(tx.toBytes()).toString("base64");
}

async function signature(app: App, body: { address: string; usd: number }, payload: object = { transaction: hederaTx() }) {
  const accepted = (await challenge(app, body))[0]!;
  return encodePaymentSignatureHeader({ x402Version: 2, accepted, payload } as never);
}

async function buy(app: App, body: { address: string; usd: number }, payer?: string | AccountId) {
  const sig = await signature(app, body, { transaction: hederaTx(payer) });
  const res = await request(app).post("/compute/credits").set("payment-signature", sig).send(body);
  return { res, sig };
}

/** Starts a gated purchase; the returned promise settles once LibertAI answers after release(). */
function gated() {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const libertai: Libertai = async (url, body) => {
    await gate;
    return okLibertai(url, body);
  };
  return { libertai, release };
}

const losses = (db: ReturnType<typeof openDb>) =>
  db.prepare(`SELECT * FROM ledger_entries WHERE kind = 'upstream_cost'`).all() as Record<string, unknown>[];

const sales = (db: ReturnType<typeof openDb>) =>
  db.prepare(`SELECT * FROM ledger_entries WHERE kind IN ('sale', 'owner_sale')`).all() as Record<string, unknown>[];

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("POST /compute/credits challenge", () => {
  it("asks usd + 5% in USDC on mainnet only, then HBAR with the USD fixed in the extra", async () => {
    const { app } = await setup({ networks: "testnet,mainnet" });
    const accepts = await challenge(app, { address: MIXED, usd: 1 });
    expect(accepts.map((a) => a.network)).toEqual(["hedera:mainnet", "hedera:mainnet"]);
    expect(accepts[0]).toMatchObject({ asset: "0.0.456858", amount: "1050000", payTo: "0.0.5678" });
    expect(accepts[0]!.extra?.paymentFlow).toBeUndefined();
    expect(accepts[1]!.asset).toBe(HBAR_ASSET);
    expect(accepts[1]!.extra?.[USD_EXTRA]).toBe("1050000");
  });

  it("is not registered without mainnet", async () => {
    const { app } = await setup({ networks: "testnet" });
    const res = await request(app).post("/compute/credits").send({ address: MIXED, usd: 1 });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "compute credits are sold on mainnet only" });
    expect(res.headers["payment-required"]).toBeUndefined();
  });

  it("rejects a mixed-case address with a wrong checksum before any 402", async () => {
    const { app } = await setup();
    const bad = MIXED.replace(/[a-f]/, (c) => c.toUpperCase());
    const res = await request(app).post("/compute/credits").send({ address: bad, usd: 1 });
    expect(res.status).toBe(400);
    expect(res.headers["payment-required"]).toBeUndefined();
  });

  it.each([5.000001, 0.0049, "1"])("rejects usd %s before any 402", async (usd) => {
    const { app } = await setup();
    const res = await request(app).post("/compute/credits").send({ address: MIXED, usd });
    expect(res.status).toBe(400);
    expect(res.headers["payment-required"]).toBeUndefined();
  });

  it("answers 503 before any 402 when the float would drop under $1", async () => {
    const { app } = await setup({ usdc: "1.999999" });
    const res = await request(app).post("/compute/credits").send({ address: MIXED, usd: 1 });
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: "compute credits temporarily unavailable" });
    expect(res.headers["payment-required"]).toBeUndefined();
  });

  it("answers 503 when the Base balance is unknown", async () => {
    const { app } = await setup({ usdc: null });
    expect((await request(app).post("/compute/credits").send({ address: MIXED, usd: 1 })).status).toBe(503);
  });
});

describe("POST /compute/credits purchase", () => {
  it("buys at a usd ceiling for the checksummed address, settles once and books a sale", async () => {
    const { app, f, db, credits } = await setup();
    const { res } = await buy(app, { address: MIXED.toLowerCase(), usd: 1 });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      address: MIXED,
      usd: 1,
      credits: 1_000_000,
      messageHash: "hash1",
      alephMessageUrl: "https://aleph.test/api/v0/messages/hash1",
      paymentTx: null,
      note: "credits arrive on the address within a few minutes",
    });
    expect(credits.calls).toEqual([{ maxAtomic: 1_000_000n, url: CREDITS_URL, body: { address: MIXED, amount: 1 } }]);
    expect(f.mainnet.verify).toHaveBeenCalledOnce();
    expect(f.mainnet.settle).toHaveBeenCalledOnce();
    const rows = sales(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: "sale",
      env: "mainnet",
      model: "aleph-credits",
      upstream_provider: "libertai-credits",
      amount: "1.050000",
      upstream_cost: "1.000000",
      upstream_pay_to: LIBERTAI_PAY_TO.toLowerCase(),
      upstream_link: "pending",
      upstream_tx: null,
      margin: "0.050000",
      tx_id: "0.0.9@1.2",
    });
  });

  it("links the upstream tx when LibertAI reports it", async () => {
    const libertai: Libertai = async () => ({ res: Response.json({ item_hash: "h" }), settled: { amountAtomic: 500_000n, transaction: "0xbase" } });
    const { app, db } = await setup({ libertai });
    const { res } = await buy(app, { address: MIXED, usd: 0.5 });
    expect(res.body.paymentTx).toBe("0xbase");
    expect(sales(db)[0]).toMatchObject({ upstream_tx: "0xbase", upstream_link: "linked", upstream_cost: "0.500000" });
  });

  it.each([
    ["LibertAI 500", (async () => ({ res: new Response("boom", { status: 500 }) })) as Libertai],
    ["no item_hash", (async () => ({ res: Response.json({ ok: true }) })) as Libertai],
    ["timeout", (() => new Promise(() => {})) as Libertai],
  ])("%s: error status, never settled, no sale row", async (_name, libertai) => {
    const { app, f, db, onSettled } = await setup({ libertai, timeoutMs: 50 });
    const { res } = await buy(app, { address: MIXED, usd: 1 });
    expect(res.status).toBe(502);
    expect(res.body).toEqual({ error: "credit purchase failed, you were not charged" });
    expect(f.mainnet.settle).not.toHaveBeenCalled();
    expect(onSettled).not.toHaveBeenCalled();
    expect(sales(db)).toHaveLength(0);
  });

  it("refuses a replayed payment with 409 and buys once", async () => {
    const { app, f, credits } = await setup();
    const body = { address: MIXED, usd: 1 };
    const first = await buy(app, body);
    expect(first.res.status).toBe(200);
    const again = await request(app).post("/compute/credits").set("payment-signature", first.sig).send(body);
    expect(again.status).toBe(409);
    expect(again.body).toEqual({ error: "this payment was already used" });
    expect(credits.calls).toHaveLength(1);
    expect(f.mainnet.settle).toHaveBeenCalledOnce();
  });

  it("refuses the same payment sent concurrently: one purchase only", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const libertai: Libertai = async (url, body) => {
      await gate;
      return okLibertai(url, body);
    };
    const { app, credits } = await setup({ libertai });
    const body = { address: MIXED, usd: 1 };
    const sig = await signature(app, body);
    const a = request(app).post("/compute/credits").set("payment-signature", sig).send(body).then((r) => r);
    await vi.waitFor(() => expect(credits.calls).toHaveLength(1));
    const b = await request(app).post("/compute/credits").set("payment-signature", sig).send(body);
    expect(b.status).toBe(409);
    release();
    expect((await a).status).toBe(200);
    expect(credits.calls).toHaveLength(1);
  });
});

describe("POST /compute/credits float reservation", () => {
  async function inFlight(libertai: (gate: Promise<void>) => Libertai) {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const ctx = await setup({ usdc: "4.5", libertai: libertai(gate) });
    const a = buy(ctx.app, { address: MIXED, usd: 2 });
    await vi.waitFor(() => expect(ctx.credits.calls).toHaveLength(1));
    return { ...ctx, a, release };
  }

  it("refuses a concurrent purchase over the float, and releases after success", async () => {
    const { app, a, release } = await inFlight((gate) => async (url, body) => {
      await gate;
      return okLibertai(url, body);
    });
    // 4.5 - 2 reserved - 2 < 1
    expect((await request(app).post("/compute/credits").send({ address: MIXED, usd: 2 })).status).toBe(503);
    release();
    expect((await a).res.status).toBe(200);
    // 4.5 - 2 just spent - 1 >= 1 only once the reservation is gone
    expect((await request(app).post("/compute/credits").send({ address: MIXED, usd: 1 })).status).toBe(402);
  });

  it("releases the reservation after a failure", async () => {
    const { app, a, release } = await inFlight((gate) => async () => {
      await gate;
      return { res: new Response("boom", { status: 500 }) };
    });
    expect((await request(app).post("/compute/credits").send({ address: MIXED, usd: 2 })).status).toBe(503);
    release();
    expect((await a).res.status).toBe(502);
    // The failed call signed a payment, so its 2 still count: 4.5 - 2 - 1 >= 1 only without the reservation.
    expect((await request(app).post("/compute/credits").send({ address: MIXED, usd: 1 })).status).toBe(402);
  });

  it("releases the reservation of an unpaid 402", async () => {
    const { app } = await setup({ usdc: "3.5" });
    for (let i = 0; i < 3; i++) expect((await request(app).post("/compute/credits").send({ address: MIXED, usd: 2.5 })).status).toBe(402);
  });
});

describe("POST /compute/credits losses", () => {
  it("books what LibertAI kept when it settled our payment and failed: not charged, no sale", async () => {
    const libertai: Libertai = async () => ({ res: new Response("boom", { status: 500 }), settled: { amountAtomic: 1_000_000n, transaction: "0xkept" } });
    const { app, f, db, onSettled } = await setup({ libertai });
    const { res } = await buy(app, { address: MIXED, usd: 1 });
    expect(res.status).toBe(502);
    expect(f.mainnet.settle).not.toHaveBeenCalled();
    expect(onSettled).not.toHaveBeenCalled();
    expect(sales(db)).toHaveLength(0);
    const rows = losses(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      env: "mainnet",
      chain: "base",
      asset: "USDC",
      amount: "-1.000000",
      usd_value: -1,
      counterparty: LIBERTAI_PAY_TO,
      tx_id: "0xkept",
      upstream_tx: "0xkept",
      upstream_link: "linked",
      upstream_cost: "1.000000",
    });
    expect(rows[0]!.request_id).toEqual(expect.any(String));
    expect(String(rows[0]!.note)).toMatch(/^owed by LibertAI: /);
    expect(summary(db, "mainnet").costsUsd).toBe(1);
    expect(pnlSeries(db, "mainnet", undefined, true).finalUsd).toBe(-1);
  });

  it("books a kept payment without a tx as pending for the upstream linker", async () => {
    const libertai: Libertai = async () => ({ res: Response.json({ ok: true }), settled: { amountAtomic: 500_000n } });
    const { app, db } = await setup({ libertai });
    expect((await buy(app, { address: MIXED, usd: 0.5 })).res.status).toBe(502);
    expect(losses(db)).toEqual([
      expect.objectContaining({ tx_id: null, upstream_tx: null, upstream_link: "pending", upstream_pay_to: LIBERTAI_PAY_TO.toLowerCase(), upstream_cost: "0.500000" }),
    ]);
  });

  it("books nothing when LibertAI took no payment", async () => {
    const { app, db } = await setup({ libertai: async () => ({ res: new Response("boom", { status: 500 }) }) });
    expect((await buy(app, { address: MIXED, usd: 1 })).res.status).toBe(502);
    expect(losses(db)).toHaveLength(0);
  });

  it("books an unpaid delivery when the customer's settle fails after LibertAI delivered", async () => {
    const { app, f, db, onSettled } = await setup();
    vi.mocked(f.mainnet.settle).mockResolvedValueOnce({ success: false, errorReason: "expired", transaction: "", network: "hedera:mainnet" } as never);
    const { res } = await buy(app, { address: MIXED, usd: 1 });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(onSettled).not.toHaveBeenCalled();
    expect(sales(db)).toHaveLength(0);
    const rows = losses(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ note: "unpaid delivery: hash1 (payer 0.0.9)", usd_value: -1, upstream_cost: "1.000000", upstream_link: "pending", counterparty: LIBERTAI_PAY_TO });
    expect(summary(db, "mainnet").costsUsd).toBe(1);
    expect(pnlSeries(db, "mainnet", undefined, true).finalUsd).toBe(-1);
  });

  it("books an unpaid delivery when LibertAI answers after the timeout", async () => {
    const libertai: Libertai = async (url, body) => {
      await new Promise((r) => setTimeout(r, 100));
      return okLibertai(url, body);
    };
    const { app, db, f } = await setup({ libertai, timeoutMs: 20 });
    expect((await buy(app, { address: MIXED, usd: 1 })).res.status).toBe(502);
    expect(f.mainnet.settle).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(losses(db)).toEqual([expect.objectContaining({ note: "unpaid delivery: hash1 (payer 0.0.9)", usd_value: -1 })]));
    expect(sales(db)).toHaveLength(0);
  });
});

describe("POST /compute/credits stale Base balance", () => {
  it("answers 503 once the balance has not been read for twice its TTL, so a frozen value never re-opens the float", async () => {
    let now = 0;
    const readContract = vi.fn().mockResolvedValueOnce(3_000_000n).mockRejectedValue(new Error("rpc down"));
    const baseBalance = createBaseBalanceReader({ address: "0x1111111111111111111111111111111111111111", publicClient: { readContract, getBalance: vi.fn(async () => 0n) } as never, now: () => now });
    const { app } = await setup({ baseBalance });
    expect((await buy(app, { address: MIXED, usd: 1.5 })).res.status).toBe(200);
    now = 61_000;
    // Failed refresh, value 3 still served, recent 1.5 counted: 3 - 1.5 - 1.5 < 1.
    expect((await request(app).post("/compute/credits").send({ address: MIXED, usd: 1.5 })).status).toBe(503);
    expect((await request(app).post("/compute/credits").send({ address: MIXED, usd: 0.5 })).status).toBe(402);
    now = 130_000;
    vi.setSystemTime(Date.now() + 130_000);
    try {
      expect((await request(app).post("/compute/credits").send({ address: MIXED, usd: 0.5 })).status).toBe(503);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("POST /compute/credits Base top-up", () => {
  it("serves the order when the top-up raises the float", async () => {
    const box: { balance?: { usdc: string | null } } = {};
    const topUpBase = vi.fn(async () => void (box.balance!.usdc = "10"));
    const { app, balance } = await setup({ usdc: "1.5", topUpBase });
    box.balance = balance;
    expect((await request(app).post("/compute/credits").send({ address: MIXED, usd: 1 })).status).toBe(402);
    expect(topUpBase).toHaveBeenCalledOnce();
  });

  it("asks the top-up for the order plus the $1 float, reservations included", async () => {
    const topUpBase = vi.fn(async () => {});
    const { app } = await setup({ usdc: "3", topUpBase });
    expect((await request(app).post("/compute/credits").send({ address: MIXED, usd: 5 })).status).toBe(503);
    expect(topUpBase).toHaveBeenCalledExactlyOnceWith({ needUsd: 6 });
  });

  it("a $5 order with $3 on Base and $10 in Aave: the upkeep withdraws enough and the order proceeds", async () => {
    const world = { usdc: 3, aToken: 10 };
    const box: { balance?: { usdc: string | null } } = {};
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
        box.balance!.usdc = String(world.usdc);
        return "ok";
      },
      buyEth: async () => "ok",
      limits: DEFAULT_LIMITS,
      log: () => {},
    });
    const { app, balance } = await setup({ usdc: "3", topUpBase: upkeep.tick });
    box.balance = balance;
    expect((await request(app).post("/compute/credits").send({ address: MIXED, usd: 5 })).status).toBe(402);
    expect(world.usdc).toBeGreaterThanOrEqual(6);
    expect(world.aToken).toBeGreaterThan(6);
  });

  it("answers 503 when the top-up leaves the float short", async () => {
    const topUpBase = vi.fn(async () => {});
    const { app } = await setup({ usdc: "1.5", topUpBase });
    expect((await request(app).post("/compute/credits").send({ address: MIXED, usd: 1 })).status).toBe(503);
    expect(topUpBase).toHaveBeenCalledOnce();
  });

  it("never calls the top-up when the float covers the order or the balance is unknown", async () => {
    const topUpBase = vi.fn(async () => {});
    expect((await request((await setup({ topUpBase })).app).post("/compute/credits").send({ address: MIXED, usd: 1 })).status).toBe(402);
    expect((await request((await setup({ usdc: null, topUpBase })).app).post("/compute/credits").send({ address: MIXED, usd: 1 })).status).toBe(503);
    expect(topUpBase).not.toHaveBeenCalled();
  });
});

describe("POST /compute/credits replay key", () => {
  it("refuses a reformatted payload carrying the same Hedera transaction: one purchase", async () => {
    const { app, f, credits } = await setup();
    const body = { address: MIXED, usd: 1 };
    const transaction = hederaTx();
    const first = await request(app).post("/compute/credits").set("payment-signature", await signature(app, body, { transaction })).send(body);
    expect(first.status).toBe(200);
    const reformatted = await signature(app, body, { padding: "x", transaction });
    const again = await request(app).post("/compute/credits").set("payment-signature", reformatted).send(body);
    expect(again.status).toBe(409);
    expect(again.body).toEqual({ error: "this payment was already used" });
    expect(credits.calls).toHaveLength(1);
    expect(f.mainnet.settle).toHaveBeenCalledOnce();
  });

  it("answers 400 without buying when the payload carries no decodable Hedera transaction", async () => {
    const { app, f, credits } = await setup();
    const body = { address: MIXED, usd: 1 };
    const res = await request(app).post("/compute/credits").set("payment-signature", await signature(app, body, { transaction: "bm90IGEgdHg=" })).send(body);
    expect(res.status).toBe(400);
    expect(credits.calls).toHaveLength(0);
    expect(f.mainnet.settle).not.toHaveBeenCalled();
  });
});

describe("POST /compute/credits client disconnect", () => {
  it("keeps the reservation of a purchase whose client left until LibertAI answers", async () => {
    const { libertai, release } = gated();
    const { app, credits } = await setup({ usdc: "4.5", libertai });
    const body = { address: MIXED, usd: 2 };
    const sig = await signature(app, body);
    const server = app.listen(0);
    const sockets: import("node:net").Socket[] = [];
    server.on("connection", (s) => sockets.push(s));
    try {
      const { port } = server.address() as AddressInfo;
      const abort = new AbortController();
      const a = fetch(`http://127.0.0.1:${port}/compute/credits`, {
        method: "POST",
        headers: { "content-type": "application/json", "payment-signature": sig },
        body: JSON.stringify(body),
        signal: abort.signal,
      }).catch(() => undefined);
      await vi.waitFor(() => expect(credits.calls).toHaveLength(1));
      abort.abort();
      await a;
      await vi.waitFor(() => expect(sockets.every((s) => s.destroyed)).toBe(true));
      await new Promise((r) => setImmediate(r));
      // 4.5 - 2 still reserved - 2 < 1
      expect((await request(app).post("/compute/credits").send(body)).status).toBe(503);
      release();
      // 4.5 - 2 just spent - 1 >= 1 once the reservation is gone
      await vi.waitFor(async () => expect((await request(app).post("/compute/credits").send({ address: MIXED, usd: 1 })).status).toBe(402));
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  /** Buys through a real socket that the client closes while LibertAI is still answering. */
  async function buyAndLeave(s: Awaited<ReturnType<typeof setup>>, release: () => void) {
    const body = { address: MIXED, usd: 1 };
    const sig = await signature(s.app, body);
    const server = s.app.listen(0);
    const sockets: import("node:net").Socket[] = [];
    server.on("connection", (c) => sockets.push(c));
    try {
      const { port } = server.address() as AddressInfo;
      const abort = new AbortController();
      const a = fetch(`http://127.0.0.1:${port}/compute/credits`, {
        method: "POST",
        headers: { "content-type": "application/json", "payment-signature": sig },
        body: JSON.stringify(body),
        signal: abort.signal,
      }).catch(() => undefined);
      await vi.waitFor(() => expect(s.credits.calls).toHaveLength(1));
      abort.abort();
      await a;
      await vi.waitFor(() => expect(sockets.every((c) => c.destroyed)).toBe(true));
      release();
      await vi.waitFor(() => expect(s.f.mainnet.settle).toHaveBeenCalledOnce());
      await new Promise((r) => setTimeout(r, 20));
    } finally {
      server.closeAllConnections();
      server.close();
    }
  }

  it("books the sale of a settled purchase whose client left", async () => {
    const { libertai, release } = gated();
    const s = await setup({ libertai });
    await buyAndLeave(s, release);
    expect(s.onSettled).toHaveBeenCalledOnce();
    expect(sales(s.db)).toHaveLength(1);
    expect(sales(s.db)[0]).toMatchObject({ tx_id: "0.0.9@1.2", model: "aleph-credits" });
    expect(losses(s.db)).toHaveLength(0);
  });

  it("books an unpaid delivery when the payment of a client that left does not settle", async () => {
    const { libertai, release } = gated();
    const s = await setup({ libertai });
    vi.mocked(s.f.mainnet.settle).mockResolvedValueOnce({ success: false, errorReason: "expired", transaction: "", network: "hedera:mainnet" } as never);
    await buyAndLeave(s, release);
    expect(s.onSettled).not.toHaveBeenCalled();
    expect(sales(s.db)).toHaveLength(0);
    expect(losses(s.db)).toHaveLength(1);
  });
});

describe("POST /compute/credits unpaid payers", () => {
  const body = { address: MIXED, usd: 1 };

  it("refuses a payer with an unpaid delivery before verifying or buying, also after a restart over the same DB", async () => {
    const first = await setup();
    vi.mocked(first.f.mainnet.settle).mockResolvedValueOnce({ success: false, errorReason: "expired", transaction: "", network: "hedera:mainnet" } as never);
    expect((await buy(first.app, body)).res.status).toBeGreaterThanOrEqual(400);
    expect(first.credits.calls).toHaveLength(1);

    const again = (await buy(first.app, body)).res;
    expect(again.status).toBe(403);
    expect(again.body).toEqual({ error: "compute credits are not available for this payer" });
    expect(first.credits.calls).toHaveLength(1);

    const restarted = await setup({ db: first.db });
    const res = (await buy(restarted.app, body)).res;
    expect(res.status).toBe(403);
    expect(restarted.f.mainnet.verify).not.toHaveBeenCalled();
    expect(restarted.credits.calls).toHaveLength(0);
    expect((await buy(restarted.app, body, "0.0.10")).res.status).toBe(200);
  });

  it("answers 503 before any 402 once unpaid deliveries of the last 24 h reach $5", async () => {
    const db = openDb(":memory:");
    const loss = (usd: number, note: string) => recordUpstreamLoss(db, { env: "mainnet", requestId: "r", costAtomic: BigInt(Math.round(usd * 1e6)), note });
    loss(4.99, "unpaid delivery: h1 (payer 0.0.1)");
    loss(3, "owed by LibertAI: boom");
    const old = loss(3, "unpaid delivery: h0 (payer 0.0.2)");
    db.prepare(`UPDATE ledger_entries SET ts = ? WHERE id = ?`).run(new Date(Date.now() - 25 * 3600_000).toISOString(), old);
    const { app } = await setup({ db });
    expect((await request(app).post("/compute/credits").send({ address: MIXED, usd: 0.01 })).status).toBe(402);
    loss(0.01, "unpaid delivery: h2 (payer 0.0.3)");
    const res = await request(app).post("/compute/credits").send(body);
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: "compute credits temporarily unavailable" });
    expect(res.headers["payment-required"]).toBeUndefined();
  });

  it("refuses a second concurrent order from the same payer with 409 before buying", async () => {
    const { libertai, release } = gated();
    const { app, credits } = await setup({ libertai });
    const a = buy(app, body);
    await vi.waitFor(() => expect(credits.calls).toHaveLength(1));
    const b = (await buy(app, body)).res;
    expect(b.status).toBe(409);
    expect(b.body).toEqual({ error: "a credits order from this payer is already in progress" });
    expect(credits.calls).toHaveLength(1);
    release();
    expect((await a).res.status).toBe(200);
    expect((await buy(app, body)).res.status).toBe(200);
  });
});

describe("POST /compute/credits in-flight losses", () => {
  const unpaid = (db: ReturnType<typeof openDb>, usd: number) =>
    recordUpstreamLoss(db, { env: "mainnet", requestId: "r", costAtomic: BigInt(Math.round(usd * 1e6)), note: "unpaid delivery: h (payer 0.0.1)" });

  it("counts purchases in flight against the $5 unpaid-loss budget before any 402", async () => {
    const db = openDb(":memory:");
    unpaid(db, 3);
    const { libertai, release } = gated();
    const { app, credits } = await setup({ db, libertai });
    const a = buy(app, { address: MIXED, usd: 1.5 });
    await vi.waitFor(() => expect(credits.calls).toHaveLength(1));
    // 3 booked + 1.5 in flight + 1 > 5
    const over = await request(app).post("/compute/credits").send({ address: MIXED, usd: 1 });
    expect(over.status).toBe(503);
    expect(over.body).toEqual({ error: "compute credits temporarily unavailable" });
    expect(over.headers["payment-required"]).toBeUndefined();
    expect((await request(app).post("/compute/credits").send({ address: MIXED, usd: 0.5 })).status).toBe(402);
    release();
    expect((await a).res.status).toBe(200);
    expect((await request(app).post("/compute/credits").send({ address: MIXED, usd: 1 })).status).toBe(402);
  });

  it("re-checks the budget after verify: an order that passed the challenge before another started buying gets 503", async () => {
    const db = openDb(":memory:");
    unpaid(db, 3);
    const { libertai, release } = gated();
    const { app, f, credits } = await setup({ db, libertai });
    const body = { address: MIXED, usd: 1.5 };
    let resumeVerify!: () => void;
    const verifyGate = new Promise<void>((r) => (resumeVerify = r));
    vi.mocked(f.mainnet.verify).mockImplementationOnce(async () => {
      await verifyGate;
      return { isValid: true, payer: "0.0.10" } as never;
    });
    const late = buy(app, body, "0.0.10");
    await vi.waitFor(() => expect(f.mainnet.verify).toHaveBeenCalledOnce());
    const first = buy(app, body, "0.0.9");
    await vi.waitFor(() => expect(credits.calls).toHaveLength(1));
    resumeVerify();
    const res = (await late).res;
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: "compute credits temporarily unavailable" });
    expect(credits.calls).toHaveLength(1);
    release();
    expect((await first).res.status).toBe(200);
  });
});

describe("POST /compute/credits payer and address forms", () => {
  const body = { address: MIXED, usd: 1 };

  it.each([
    ["EVM-address alias in digits only", AccountId.fromEvmAddress(0, 0, "0x1111111111111111111111111111111111111111")],
    ["key alias", PrivateKey.generateECDSA().publicKey.toAccountId(0, 0)],
  ])("answers 400 without verifying or buying when the debited account is an %s", async (_name, alias) => {
    const { app, f, credits } = await setup();
    const res = (await buy(app, body, alias)).res;
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/0\.0\.N/);
    expect(f.mainnet.verify).not.toHaveBeenCalled();
    expect(credits.calls).toHaveLength(0);
  });

  it("rejects a Hedera long-zero address before any 402", async () => {
    const { app } = await setup();
    const res = await request(app).post("/compute/credits").send({ address: `0x${"00".repeat(12)}00000000000a1b2c`, usd: 1 });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/long-zero/);
    expect(res.headers["payment-required"]).toBeUndefined();
  });
});
