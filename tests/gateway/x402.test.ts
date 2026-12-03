import { decodePaymentRequiredHeader } from "@x402/core/http";
import type { FacilitatorClient } from "@x402/core/server";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import { createApp } from "../../src/gateway/app.js";
import { MODELS, type ModelSpec } from "../../src/gateway/models.js";
import { buildPaymentMiddleware, USDC_ID } from "../../src/gateway/x402.js";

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

function build() {
  const payment = buildPaymentMiddleware(cfg, {
    testnet: stubFacilitator("hedera:testnet"),
    mainnet: stubFacilitator("hedera:mainnet"),
  });
  return createApp({ cfg, upstream: vi.fn(), payment, onSettled: () => {} });
}

async function offers(app: ReturnType<typeof build>, model: string) {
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
    const accepts = await offers(build(), "nvidia/nemotron-3-super-120b");
    const byNet = Object.fromEntries(accepts.map((a) => [a.network, a]));
    expect(Object.keys(byNet).sort()).toEqual(["hedera:mainnet", "hedera:testnet"]);
    expect(byNet["hedera:testnet"]).toMatchObject({ asset: USDC_ID.testnet, payTo: "0.0.1234", amount: "2000" });
    expect(byNet["hedera:mainnet"]).toMatchObject({ asset: USDC_ID.mainnet, payTo: "0.0.5678", amount: "2000" });
  });

  it("offers mainnet only for a mainnet-only model", async () => {
    MODELS.push(meteredMainnetOnly);
    const accepts = await offers(build(), meteredMainnetOnly.id);
    expect(accepts.map((a) => a.network)).toEqual(["hedera:mainnet"]);
    expect(accepts[0]!.asset).toBe("0.0.456858");
  });

  it("accepts a model that only one enabled network supports at validation", async () => {
    MODELS.push(meteredMainnetOnly);
    const res = await request(build())
      .post("/v1/chat/completions")
      .send({ model: meteredMainnetOnly.id, messages: [{ role: "user", content: "hi" }] });
    expect(res.status).toBe(402);
  });
});
