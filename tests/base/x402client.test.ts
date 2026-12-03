import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BASE_NETWORK, BASE_USDC, paidFetch } from "../../src/base/x402client.js";

const cfg = { agentKey: `0x${"11".repeat(32)}` as `0x${string}`, baseRpcUrl: "http://127.0.0.1:1" };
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

async function run(c: typeof cfg, accepts: unknown[]) {
  const { fake } = server402(accepts);
  globalThis.fetch = fake as unknown as typeof fetch;
  const pay = paidFetch(c);
  return { pay, fake, res: pay("http://x/") };
}

describe("paidFetch spending guard", () => {
  it("pays an in-policy requirement and exposes the payment once", async () => {
    const { pay, res } = await run(cfg, [req()]);
    expect((await res).status).toBe(200);
    expect(pay.takePayment()).toEqual({ amountAtomic: 10000n, transaction: "0xabc" });
    expect(pay.takePayment()).toBeUndefined();
  });

  it("refuses the wrong network", async () => {
    const { res } = await run(cfg, [req({ network: "eip155:1" })]);
    await expect(res).rejects.toThrow(/refused|filtered out|rejected/);
  });

  it("refuses the wrong asset", async () => {
    const { res } = await run(cfg, [req({ asset: "0x0000000000000000000000000000000000000001" })]);
    await expect(res).rejects.toThrow(/refused|filtered out|rejected/);
  });

  it("does not leak a payment into a later unpaid call", async () => {
    const { pay, fake, res } = await run(cfg, [req()]);
    await res;
    fake.mockImplementation(async () => new Response("{}", { status: 200 }));
    await pay("http://x/");
    expect(pay.takePayment()).toBeUndefined();
  });
});
