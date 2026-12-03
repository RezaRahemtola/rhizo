import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BASE_NETWORK, BASE_USDC, paidFetch, type PaidFetchConfig } from "../../src/base/x402client.js";
import { openDb } from "../../src/db/index.js";
import { insertEntry } from "../../src/db/ledger.js";

const cfg: PaidFetchConfig = {
  agentKey: `0x${"11".repeat(32)}`,
  baseRpcUrl: "http://127.0.0.1:1",
  maxPaymentUsd: 0.05,
  dailyBaseBudgetUsd: 2,
  basePayToAllowlist: [],
};
const PAYTO = "0x000000000000000000000000000000000000dEaD";

function req(over: Record<string, unknown> = {}) {
  return {
    scheme: "exact",
    network: BASE_NETWORK,
    asset: BASE_USDC,
    amount: "10000",
    payTo: PAYTO,
    maxTimeoutSeconds: 60,
    extra: { name: "USD Coin", version: "2" },
    ...over,
  };
}

function server402(accepts: unknown[]) {
  const calls: Request[] = [];
  const fake = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const r = new Request(input, init);
    calls.push(r);
    const sig = r.headers.get("PAYMENT-SIGNATURE");
    if (!sig) {
      const body = { x402Version: 2, error: "payment required", resource: { url: "http://x/" }, accepts };
      return new Response(JSON.stringify(body), {
        status: 402,
        headers: { "PAYMENT-REQUIRED": Buffer.from(JSON.stringify(body)).toString("base64") },
      });
    }
    const settle = { success: true, transaction: "0xabc", network: BASE_NETWORK, payer: "0x0" };
    return new Response("{}", {
      status: 200,
      headers: { "PAYMENT-RESPONSE": Buffer.from(JSON.stringify(settle)).toString("base64") },
    });
  });
  return { fake, calls };
}

let realFetch: typeof fetch;
beforeEach(() => {
  realFetch = globalThis.fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

async function run(c: PaidFetchConfig, accepts: unknown[], db?: ReturnType<typeof openDb>) {
  const { fake } = server402(accepts);
  globalThis.fetch = fake as unknown as typeof fetch;
  const pay = paidFetch(c, db);
  return { pay, fake, res: pay("http://x/") };
}

describe("paidFetch spending guard", () => {
  it("pays an in-policy requirement and exposes the payment once", async () => {
    const { pay, res } = await run(cfg, [req()]);
    expect((await res).status).toBe(200);
    expect(pay.takePayment()).toEqual({ amountAtomic: 10000n, transaction: "0xabc" });
    expect(pay.takePayment()).toBeUndefined();
  });

  it("refuses a 0.06 USD requirement", async () => {
    const { fake, res } = await run(cfg, [req({ amount: "60000" })]);
    await expect(res).rejects.toThrow(/refused|filtered out|rejected/);
    expect(fake).toHaveBeenCalledTimes(1);
  });

  it("refuses the wrong network", async () => {
    const { res } = await run(cfg, [req({ network: "eip155:1" })]);
    await expect(res).rejects.toThrow(/refused|filtered out|rejected/);
  });

  it("refuses the wrong asset", async () => {
    const { res } = await run(cfg, [req({ asset: "0x0000000000000000000000000000000000000001" })]);
    await expect(res).rejects.toThrow(/refused|filtered out|rejected/);
  });

  it("refuses a recipient outside the allowlist", async () => {
    const { res } = await run({ ...cfg, basePayToAllowlist: ["0x0000000000000000000000000000000000000002"] }, [req()]);
    await expect(res).rejects.toThrow(/refused|filtered out|rejected/);
  });

  it("accepts an allowlisted recipient case-insensitively", async () => {
    const { res } = await run({ ...cfg, basePayToAllowlist: [PAYTO.toLowerCase()] }, [req()]);
    expect((await res).status).toBe(200);
  });

  it("refuses when the daily budget is exhausted, seeded from the ledger", async () => {
    const db = openDb(":memory:");
    insertEntry(db, { env: "mainnet", kind: "agent_inference_cost", chain: "base", asset: "USDC", amount: "-1.995000", usdValue: -1.995 });
    const { res } = await run(cfg, [req()], db);
    await expect(res).rejects.toThrow(/daily Base budget|filtered out/);
  });

  it("tracks in-memory spend against the budget", async () => {
    const { pay, res } = await run({ ...cfg, dailyBaseBudgetUsd: 0.015 }, [req()]);
    expect((await res).status).toBe(200);
    await expect(pay("http://x/")).rejects.toThrow(/daily Base budget|filtered out/);
  });

  it("does not leak a payment into a later unpaid call", async () => {
    const { pay, fake, res } = await run(cfg, [req()]);
    await res;
    fake.mockImplementation(async () => new Response("{}", { status: 200 }));
    await pay("http://x/");
    expect(pay.takePayment()).toBeUndefined();
  });
});
