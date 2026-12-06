import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BASE_NETWORK, BASE_USDC, PriceCeilingError, paidFetch, paidRequest, signedPaymentOf } from "../../src/base/x402client.js";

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
    expect(pay.takePayment()).toEqual({ amountAtomic: 10000n, transaction: "0xabc", payTo: PAYTO });
    expect(pay.takePayment()).toBeUndefined();
    expect(pay.signedPayTo()).toBe(PAYTO);
  });

  it("refuses the wrong network", async () => {
    const { res } = await run(cfg, [req({ network: "eip155:1" })]);
    await expect(res).rejects.toThrow(/refused|filtered out|rejected/);
  });

  it("refuses the wrong asset", async () => {
    const { res } = await run(cfg, [req({ asset: "0x0000000000000000000000000000000000000001" })]);
    await expect(res).rejects.toThrow(/refused|filtered out|rejected/);
  });

  it("refuses a requirement above its ceiling, before signing", async () => {
    const { fake } = server402([req({ amount: "2000001" })]);
    globalThis.fetch = fake as unknown as typeof fetch;
    const err = await paidFetch(cfg, { maxAtomic: 2_000_000n })("http://x/").catch((e) => e);
    expect(err).toBeInstanceOf(PriceCeilingError);
    expect(err.askedAtomic).toBe(2_000_001n);
    expect(fake).toHaveBeenCalledOnce();
  });

  it("pays a requirement at its ceiling", async () => {
    const { fake } = server402([req({ amount: "2000000" })]);
    globalThis.fetch = fake as unknown as typeof fetch;
    const pay = paidFetch(cfg, { maxAtomic: 2_000_000n });
    expect((await pay("http://x/")).status).toBe(200);
    expect(pay.takePayment()).toEqual({ amountAtomic: 2_000_000n, transaction: "0xabc", payTo: PAYTO });
  });

  it("does not leak a payment into a later unpaid call", async () => {
    const { pay, fake, res } = await run(cfg, [req()]);
    await res;
    fake.mockImplementation(async () => new Response("{}", { status: 200 }));
    await pay("http://x/");
    expect(pay.takePayment()).toBeUndefined();
    expect(pay.signedPayTo()).toBeUndefined();
  });
});

describe("paidRequest", () => {
  const upto = (amount: string) =>
    req({ scheme: "upto", amount, extra: { name: "USD Coin", version: "2", facilitatorAddress: PAYTO } });

  it("refuses an upstream asking more than the ceiling, before signing", async () => {
    const { fake } = server402([upto("5000")]);
    const err = await paidRequest(cfg, "http://x/", {}, { maxAtomic: 4999n, schemes: ["upto"], fetchImpl: fake as unknown as typeof fetch }).catch((e) => e);
    expect(err).toBeInstanceOf(PriceCeilingError);
    expect(err.askedAtomic).toBe(5000n);
    expect(fake).toHaveBeenCalledOnce();
  });

  it("pays above $1 when within its own ceiling", async () => {
    const { fake, calls } = server402([req({ amount: "1500000" })]);
    const out = await paidRequest(cfg, "http://x/", {}, { maxAtomic: 2_000_000n, schemes: ["exact"], fetchImpl: fake as unknown as typeof fetch });
    expect(out.response.status).toBe(200);
    expect(out.payment).toMatchObject({ scheme: "exact", authorizedAtomic: 1_500_000n });
    expect(calls[1]!.headers.get("PAYMENT-SIGNATURE")).toBeTruthy();
  });

  it("refuses above its own ceiling when that ceiling is above $1", async () => {
    const { fake } = server402([req({ amount: "2000001" })]);
    const err = await paidRequest(cfg, "http://x/", {}, { maxAtomic: 2_000_000n, schemes: ["exact"], fetchImpl: fake as unknown as typeof fetch }).catch((e) => e);
    expect(err).toBeInstanceOf(PriceCeilingError);
    expect(err.askedAtomic).toBe(2_000_001n);
    expect(fake).toHaveBeenCalledOnce();
  });

  it("pays upto within the ceiling and reports the settled amount", async () => {
    const { fake, calls } = server402([req({ amount: "4000" }), upto("4000")]);
    const out = await paidRequest(cfg, "http://x/", {}, { maxAtomic: 4000n, schemes: ["exact", "upto"], fetchImpl: fake as unknown as typeof fetch });
    expect(out.response.status).toBe(200);
    expect(out.payment).toMatchObject({ scheme: "upto", authorizedAtomic: 4000n, settledAtomic: 4000n, transaction: "0xabc" });
    const sig = JSON.parse(Buffer.from(calls[1]!.headers.get("PAYMENT-SIGNATURE")!, "base64").toString());
    expect(sig.accepted.scheme).toBe("upto");
  });

  it("reports only the authorization when the upstream returns no PAYMENT-RESPONSE", async () => {
    const { fake } = server402([upto("5000")]);
    fake.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const r = new Request(input, init);
      if (r.headers.get("PAYMENT-SIGNATURE")) return new Response("{}", { status: 200 });
      const body = { x402Version: 2, resource: { url: "http://x/" }, accepts: [upto("5000")] };
      return new Response(JSON.stringify(body), {
        status: 402,
        headers: { "PAYMENT-REQUIRED": Buffer.from(JSON.stringify(body)).toString("base64") },
      });
    });
    const out = await paidRequest(cfg, "http://x/", {}, { maxAtomic: 6000n, schemes: ["upto"], fetchImpl: fake as unknown as typeof fetch });
    expect(out.payment).toEqual({ scheme: "upto", authorizedAtomic: 5000n, payTo: PAYTO });
  });

  it("caps a reported settlement at the authorized amount", async () => {
    const { fake } = server402([upto("4000")]);
    const settle = { success: true, transaction: "0xabc", network: BASE_NETWORK, payer: "0x0", amount: "9000" };
    fake.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const r = new Request(input, init);
      if (r.headers.get("PAYMENT-SIGNATURE")) {
        return new Response("{}", { status: 200, headers: { "PAYMENT-RESPONSE": Buffer.from(JSON.stringify(settle)).toString("base64") } });
      }
      const body = { x402Version: 2, resource: { url: "http://x/" }, accepts: [upto("4000")] };
      return new Response(JSON.stringify(body), { status: 402, headers: { "PAYMENT-REQUIRED": Buffer.from(JSON.stringify(body)).toString("base64") } });
    });
    const out = await paidRequest(cfg, "http://x/", {}, { maxAtomic: 5000n, schemes: ["upto"], fetchImpl: fake as unknown as typeof fetch });
    expect(out.payment?.settledAtomic).toBe(4000n);
  });

  it("tags a failure after signing with the signed payment", async () => {
    const { fake } = server402([upto("4000")]);
    fake.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const r = new Request(input, init);
      if (r.headers.get("PAYMENT-SIGNATURE")) throw new TypeError("fetch failed");
      const body = { x402Version: 2, resource: { url: "http://x/" }, accepts: [upto("4000")] };
      return new Response(JSON.stringify(body), { status: 402, headers: { "PAYMENT-REQUIRED": Buffer.from(JSON.stringify(body)).toString("base64") } });
    });
    const err = await paidRequest(cfg, "http://x/", {}, { maxAtomic: 5000n, schemes: ["upto"], fetchImpl: fake as unknown as typeof fetch }).catch((e) => e);
    expect(signedPaymentOf(err)).toEqual({ scheme: "upto", authorizedAtomic: 4000n, payTo: PAYTO });
  });

  it("does not tag a failure before signing", async () => {
    const fake = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    const err = await paidRequest(cfg, "http://x/", {}, { maxAtomic: 5000n, schemes: ["upto"], fetchImpl: fake as unknown as typeof fetch }).catch((e) => e);
    expect(signedPaymentOf(err)).toBeUndefined();
  });
});
