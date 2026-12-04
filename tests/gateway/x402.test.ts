import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import type { FacilitatorClient } from "@x402/core/server";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import { createApp } from "../../src/gateway/app.js";
import { MODELS, type ModelSpec } from "../../src/gateway/models.js";
import { buildPaymentMiddleware, FACILITATOR_RETRY_MS, USDC_ID } from "../../src/gateway/x402.js";
import { settlementEntry } from "../../src/db/capital.js";
import { openDb } from "../../src/db/index.js";
import { hasRevenueTx, insertEntry } from "../../src/db/ledger.js";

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

async function build(facilitators = { testnet: stubFacilitator("hedera:testnet"), mainnet: stubFacilitator("hedera:mainnet") }) {
  const payment = await buildPaymentMiddleware(cfg, facilitators);
  const upstream = vi.fn(async () => ({ status: 200, json: { choices: [] } }));
  return createApp({ cfg, upstream, payment, onSettled: () => {} });
}

async function offers(app: Awaited<ReturnType<typeof build>>, model: string) {
  const res = await request(app)
    .post("/v1/chat/completions")
    .send({ model, messages: [{ role: "user", content: "hi" }] });
  expect(res.status).toBe(402);
  const header = res.headers["payment-required"];
  return decodePaymentRequiredHeader(header!).accepts;
}

const meteredMainnetOnly: ModelSpec = {
  id: "test/metered-mainnet",
  name: "Metered",
  upstream: "libertai",
  upstreamId: "metered",
  billing: "metered",
  inPrice: 0.000001,
  outPrice: 0.000002,
  contextLength: 8192,
  maxOutput: 4096,
  networks: ["mainnet"],
  inputModalities: ["text"],
  supportedParameters: [],
  description: "test",
};

describe("multi-network payment offers", () => {
  afterEach(() => {
    const i = MODELS.indexOf(meteredMainnetOnly);
    if (i >= 0) MODELS.splice(i, 1);
  });

  it("offers testnet and mainnet for a free model", async () => {
    const accepts = await offers(await build(), "nvidia/nemotron-3-super-120b");
    const byNet = Object.fromEntries(accepts.map((a) => [a.network, a]));
    expect(Object.keys(byNet).sort()).toEqual(["hedera:mainnet", "hedera:testnet"]);
    expect(byNet["hedera:testnet"]).toMatchObject({ asset: USDC_ID.testnet, payTo: "0.0.1234", amount: "2000" });
    expect(byNet["hedera:mainnet"]).toMatchObject({ asset: USDC_ID.mainnet, payTo: "0.0.5678", amount: "2000" });
  });

  it("offers mainnet only for a mainnet-only model", async () => {
    MODELS.push(meteredMainnetOnly);
    const accepts = await offers(await build(), meteredMainnetOnly.id);
    expect(accepts.map((a) => a.network)).toEqual(["hedera:mainnet"]);
    expect(accepts[0]!.asset).toBe("0.0.456858");
  });

  it("accepts a model that only one enabled network supports at validation", async () => {
    MODELS.push(meteredMainnetOnly);
    const res = await request(await build())
      .post("/v1/chat/completions")
      .send({ model: meteredMainnetOnly.id, messages: [{ role: "user", content: "hi" }] });
    expect(res.status).toBe(402);
  });

  it("lists testnet before mainnet regardless of ENABLED_NETWORKS order", async () => {
    const reversed = loadConfig({
      AGENT_PRIVATE_KEY: `0x${"11".repeat(32)}`,
      ENABLED_NETWORKS: "mainnet,testnet",
      HEDERA_TESTNET_ACCOUNT: "0.0.1234",
      HEDERA_MAINNET_ACCOUNT: "0.0.5678",
    });
    const payment = await buildPaymentMiddleware(reversed, {
      testnet: stubFacilitator("hedera:testnet"),
      mainnet: stubFacilitator("hedera:mainnet"),
    });
    const app = createApp({ cfg: reversed, upstream: vi.fn(), payment, onSettled: () => {} });
    expect((await offers(app, "nvidia/nemotron-3-super-120b")).map((a) => a.network)).toEqual([
      "hedera:testnet",
      "hedera:mainnet",
    ]);
  });

  it("drops a network whose facilitator is down and keeps offering the other", async () => {
    const down = stubFacilitator("hedera:mainnet");
    down.getSupported = vi.fn(async () => {
      throw new Error("down");
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const app = await build({ testnet: stubFacilitator("hedera:testnet"), mainnet: down });
    const accepts = await offers(app, "nvidia/nemotron-3-super-120b");
    expect(accepts.map((a) => a.network)).toEqual(["hedera:testnet"]);
  });

  it("returns 503 without a payment ask when no available network supports the model", async () => {
    const down = stubFacilitator("hedera:testnet");
    down.getSupported = vi.fn(async () => {
      throw new Error("down");
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const testnetOnly = { ...meteredMainnetOnly, id: "test/testnet-only", networks: ["testnet" as const] };
    MODELS.push(testnetOnly);
    try {
      const app = await build({ testnet: down, mainnet: stubFacilitator("hedera:mainnet") });
      const res = await request(app)
        .post("/v1/chat/completions")
        .send({ model: testnetOnly.id, messages: [{ role: "user", content: "hi" }] });
      expect(res.status).toBe(503);
      expect(res.headers["payment-required"]).toBeUndefined();
    } finally {
      MODELS.splice(MODELS.indexOf(testnetOnly), 1);
    }
  });

  it.each(["testnet", "mainnet"] as const)("routes verify and settle only to the %s facilitator", async (net) => {
    const f = { testnet: stubFacilitator("hedera:testnet"), mainnet: stubFacilitator("hedera:mainnet") };
    const app = await build(f);
    const body = { model: "nvidia/nemotron-3-super-120b", messages: [{ role: "user", content: "hi" }] };
    const accepts = await offers(app, body.model);
    const accepted = accepts.find((a) => a.network === `hedera:${net}`)!;
    const header = encodePaymentSignatureHeader({ x402Version: 2, accepted, payload: {} } as never);
    const res = await request(app).post("/v1/chat/completions").set("payment-signature", header).send(body);
    expect(res.status).toBe(200);
    const other = net === "testnet" ? "mainnet" : "testnet";
    expect(f[net].verify).toHaveBeenCalledOnce();
    expect(f[net].settle).toHaveBeenCalledOnce();
    expect(f[other].verify).not.toHaveBeenCalled();
    expect(f[other].settle).not.toHaveBeenCalled();
  });

  it("boots and answers 503 when every facilitator is unreachable", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const dead = (n: string) => {
      const f = stubFacilitator(n);
      f.getSupported = vi.fn(async () => {
        throw new Error("down");
      });
      return f;
    };
    const payment = await buildPaymentMiddleware(cfg, { testnet: dead("hedera:testnet"), mainnet: dead("hedera:mainnet") });
    payment.stop();
    const app = createApp({ cfg, upstream: vi.fn(), payment, onSettled: () => {} });
    expect((await request(app).get("/health")).status).toBe(200);
    const res = await request(app)
      .post("/v1/chat/completions")
      .send({ model: "nvidia/nemotron-3-super-120b", messages: [{ role: "user", content: "hi" }] });
    expect(res.status).toBe(503);
    expect(res.headers["payment-required"]).toBeUndefined();
  });

  it("offers a network again once its facilitator recovers", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const mainnet = stubFacilitator("hedera:mainnet");
    const working = mainnet.getSupported;
    mainnet.getSupported = vi.fn(async () => {
      throw new Error("down");
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const payment = await buildPaymentMiddleware(cfg, { testnet: stubFacilitator("hedera:testnet"), mainnet });
      const app = createApp({ cfg, upstream: vi.fn(), payment, onSettled: () => {} });
      const model = "nvidia/nemotron-3-super-120b";
      expect((await offers(app, model)).map((a) => a.network)).toEqual(["hedera:testnet"]);

      mainnet.getSupported = working;
      await vi.advanceTimersByTimeAsync(FACILITATOR_RETRY_MS);
      expect((await offers(app, model)).map((a) => a.network)).toEqual(["hedera:testnet", "hedera:mainnet"]);
      payment.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps retrying after a retry attempt throws", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const mainnet = stubFacilitator("hedera:mainnet");
    const working = mainnet.getSupported;
    mainnet.getSupported = vi.fn(async () => {
      throw new Error("down");
    });
    let reads = 0;
    const facilitators = {
      testnet: stubFacilitator("hedera:testnet"),
      get mainnet() {
        reads++;
        if (reads === 2) throw new Error("boom");
        return mainnet;
      },
    };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const payment = await buildPaymentMiddleware(cfg, facilitators);
      const app = createApp({ cfg, upstream: vi.fn(), payment, onSettled: () => {} });
      mainnet.getSupported = working;
      await vi.advanceTimersByTimeAsync(FACILITATOR_RETRY_MS);
      expect(reads).toBe(2);
      expect((await offers(app, "nvidia/nemotron-3-super-120b")).map((a) => a.network)).toEqual(["hedera:testnet"]);
      await vi.advanceTimersByTimeAsync(FACILITATOR_RETRY_MS);
      expect((await offers(app, "nvidia/nemotron-3-super-120b")).map((a) => a.network)).toEqual(["hedera:testnet", "hedera:mainnet"]);
      payment.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("hollow payer hint", () => {
  const body = { model: "nvidia/nemotron-3-super-120b", messages: [{ role: "user", content: "hi" }] };

  async function pay(f: ReturnType<typeof stubFacilitator>) {
    const app = await build({ testnet: f, mainnet: stubFacilitator("hedera:mainnet") });
    const accepted = (await offers(app, body.model)).find((a) => a.network === "hedera:testnet")!;
    const header = encodePaymentSignatureHeader({ x402Version: 2, accepted, payload: {} } as never);
    const res = await request(app).post("/v1/chat/completions").set("payment-signature", header).send(body);
    return { res, error: decodePaymentRequiredHeader(res.headers["payment-required"]!).error };
  }

  function mirror(key: unknown, ok = true) {
    const fetchStub = vi.fn(async (_url: string) => ({ ok, json: async () => ({ key }) }));
    vi.stubGlobal("fetch", fetchStub);
    return fetchStub;
  }

  afterEach(() => vi.unstubAllGlobals());

  function rejecting(kind: "result" | "throw") {
    const f = stubFacilitator("hedera:testnet");
    const failure = { isValid: false, invalidReason: "invalid_exact_hedera_payload_signature_invalid", payer: "0.0.999" };
    f.verify = vi.fn(async () => {
      if (kind === "result") return failure;
      throw Object.assign(new Error(failure.invalidReason), { name: "VerifyError", payer: failure.payer });
    }) as never;
    return f;
  }

  it.each(["result", "throw"] as const)("explains a hollow payer on a %s verify failure", async (kind) => {
    const fetchStub = mirror(null);
    const { res, error } = await pay(rejecting(kind));
    expect(res.status).toBe(402);
    expect(error).toBe(
      "Your Hedera account 0.0.999 has no key on-chain yet (it was created by sending to its EVM address). Sign any transaction with it once, for example send 1 tinybar from it, then retry.",
    );
    expect(fetchStub.mock.calls[0]![0]).toBe("https://testnet.mirrornode.hedera.com/api/v1/accounts/0.0.999");
  });

  it("keeps the facilitator error for a payer with a key", async () => {
    mirror({ _type: "ED25519", key: "abc" });
    const { res, error } = await pay(rejecting("result"));
    expect(res.status).toBe(402);
    expect(error).toBe("invalid_exact_hedera_payload_signature_invalid");
  });

  it("keeps the facilitator error when the mirror lookup fails", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("mirror down"); }));
    const { error } = await pay(rejecting("result"));
    expect(error).toBe("invalid_exact_hedera_payload_signature_invalid");
  });
});

describe("upfront flow for metered models", () => {
  const body = { model: "anthropic/claude-haiku-4.5", messages: [{ role: "user", content: "hi" }] };
  const quote = Object.assign(async (_b: unknown, m: ModelSpec) => (m.billing === "metered" ? 7527n : 2000n), { invalidate: () => {} });

  async function setup(upstreamStatus: number) {
    const f = { testnet: stubFacilitator("hedera:testnet"), mainnet: stubFacilitator("hedera:mainnet") };
    const payment = await buildPaymentMiddleware(cfg, f, quote);
    const onSettled = vi.fn();
    const refund = vi.fn(async (_r: { payer: string; paidAtomic: bigint; upstreamCostAtomic: bigint }) => ({ chargeAtomic: 2400n, refundAtomic: 4127n, txId: "0.0.5678@1.1" }));
    const upstream = vi.fn(async () => ({
      status: upstreamStatus,
      json: { model: "claude-haiku-4-5-20251001", choices: [] },
      payment: { scheme: "upto" as const, authorizedAtomic: 6272n, settledAtomic: 2000n, transaction: "0xabc", payTo: "0xbr" },
    }));
    const app = createApp({ cfg, upstream, payment, onSettled, quote, refund });
    payment.stop();
    return { app, f, onSettled, refund, upstream };
  }

  it("offers metered models with paymentFlow upfront on mainnet only, free models without it", async () => {
    const { app } = await setup(200);
    const accepts = await offers(app, body.model);
    expect(accepts).toHaveLength(1);
    expect(accepts[0]).toMatchObject({ network: "hedera:mainnet", amount: "7527" });
    expect(accepts[0]!.extra?.paymentFlow).toBe("upfront");
    const free = await offers(app, "nvidia/nemotron-3-super-120b");
    expect(free.every((a) => a.extra?.paymentFlow === undefined)).toBe(true);
  });

  it.each([
    [200, 200],
    [500, 502],
  ])("settles before the upstream call, records revenue and sends the refund header (upstream %i)", async (upstreamStatus, expected) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { app, f, onSettled, refund, upstream } = await setup(upstreamStatus);
    const accepted = (await offers(app, body.model))[0]!;
    f.mainnet.settle = vi.fn(async () => {
      expect(upstream).not.toHaveBeenCalled();
      return { success: true, transaction: "0.0.1@1.2", network: "hedera:mainnet", payer: "0.0.9" };
    }) as never;
    const header = encodePaymentSignatureHeader({ x402Version: 2, accepted, payload: { transaction: "abc" } } as never);
    const res = await request(app).post("/v1/chat/completions").set("payment-signature", header).send(body);
    expect(res.status).toBe(expected);
    expect(f.mainnet.settle).toHaveBeenCalledOnce();
    expect(upstream).toHaveBeenCalledOnce();
    expect(onSettled).toHaveBeenCalledWith(expect.objectContaining({ network: "mainnet", payer: "0.0.9", txId: "0.0.1@1.2", amountAtomic: 7527n }));
    expect(refund.mock.calls[0]![0]).toMatchObject({ payer: "0.0.9", paidAtomic: 7527n, upstreamCostAtomic: upstreamStatus === 200 ? 2000n : 0n });
    expect(res.headers["x-rhizo-refund-tx"]).toBe("0.0.5678@1.1");
  });

  it("refuses a second request whose settlement tx is already in the ledger", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const db = openDb(":memory:");
    const f = { testnet: stubFacilitator("hedera:testnet"), mainnet: stubFacilitator("hedera:mainnet") };
    const payment = await buildPaymentMiddleware(cfg, f, quote);
    payment.stop();
    const upstream = vi.fn(async () => ({ status: 200, json: { choices: [] }, payment: { scheme: "upto" as const, authorizedAtomic: 6272n, settledAtomic: 2000n, payTo: "0xbr" } }));
    const app = createApp({
      cfg,
      upstream,
      payment,
      quote,
      onSettled: (e) =>
        void insertEntry(db, settlementEntry({ env: e.network, amount: "0.007527", payer: e.payer, txId: e.txId, explorerUrl: "x", requestId: e.requestId }, [])),
      alreadySettled: (tx) => hasRevenueTx(db, tx),
      refund: async () => ({ chargeAtomic: 0n, refundAtomic: 0n }),
    });
    const accepted = (await offers(app, body.model))[0]!;
    const send = (n: number) =>
      request(app)
        .post("/v1/chat/completions")
        .set("payment-signature", encodePaymentSignatureHeader({ x402Version: 2, accepted, payload: { transaction: `t${n}` } } as never))
        .send(body);
    expect((await send(1)).status).toBe(200);
    expect((await send(2)).status).toBe(409);
    expect(upstream).toHaveBeenCalledOnce();
  });
});
