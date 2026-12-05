import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PaidFetch, Payment } from "../../src/base/x402client.js";
import { createUpstreamLinker, type LinkerClient } from "../../src/base/upstream-linker.js";
import { openDb, type Db } from "../../src/db/index.js";
import { listEntries, summary } from "../../src/db/ledger.js";
import { pnlSeries } from "../../src/dashboard/pnl.js";
import { buyCredits, readCompute } from "../../src/compute/aleph.js";
import { executeCreditBuy } from "../../src/tee/credits.js";

const OWNER = "0x238224C744F4b90b4494516e074D2676ECfC6803";
const fixture = (name: string) => readFileSync(new URL(`../fixtures/${name}`, import.meta.url), "utf8");
const json = (body: string, status = 200) => new Response(body, { status, headers: { "content-type": "application/json" } });

function fakePaid(impl: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>, payment?: Payment): PaidFetch & { mock: ReturnType<typeof vi.fn> } {
  const mock = vi.fn(impl);
  let last: Payment | undefined;
  const pay = (async (input: RequestInfo | URL, init?: RequestInit) => {
    last = payment;
    return mock(input, init);
  }) as PaidFetch & { mock: typeof mock };
  pay.takePayment = () => {
    const p = last;
    last = undefined;
    return p;
  };
  pay.signedPayTo = () => payment?.payTo;
  pay.mock = mock;
  return pay;
}

describe("readCompute", () => {
  it("reads the credit balance and the per-second credit cost of the owner", async () => {
    const urls: string[] = [];
    const fetchFn = vi.fn(async (u: string | URL | Request) => {
      urls.push(String(u));
      return json(String(u).includes("/costs") ? fixture("aleph-costs.json") : fixture("aleph-balance.json"));
    }) as unknown as typeof fetch;
    const c = await readCompute(OWNER, "https://api2.aleph.im", fetchFn);
    expect(urls.sort()).toEqual([
      `https://api2.aleph.im/api/v0/addresses/${OWNER}/balance`,
      `https://api2.aleph.im/api/v0/costs?address=${OWNER}`,
    ]);
    expect(c.credits).toBe(20299007970);
    expect(c.costPerHour).toBeCloseTo(1307.202173 * 3600, 0);
    expect(c.runwayDays).toBeCloseTo(20299007970 / (1307.202173 * 3600 * 24), 3);
  });

  it("has no runway without a cost", async () => {
    const costs = JSON.stringify({ summary: { total_cost_credit: "0" } });
    const fetchFn = (async (u: string) => json(u.includes("/costs") ? costs : fixture("aleph-balance.json"))) as unknown as typeof fetch;
    expect(await readCompute(OWNER, "https://api2.aleph.im", fetchFn)).toMatchObject({ costPerHour: 0, runwayDays: null });
  });

  it("throws on an API error or a missing field", async () => {
    const down = (async () => new Response("bad gateway", { status: 502 })) as unknown as typeof fetch;
    await expect(readCompute(OWNER, "https://api2.aleph.im", down)).rejects.toThrow(/502/);
    const empty = (async () => json("{}")) as unknown as typeof fetch;
    await expect(readCompute(OWNER, "https://api2.aleph.im", empty)).rejects.toThrow();
  });
});

describe("buyCredits", () => {
  it("posts {address, amount} and returns the credit message hash and payment", async () => {
    const pay = fakePaid(async () => json(JSON.stringify({ item_hash: "abc123" })), { amountAtomic: 2_000_000n, transaction: "0xtx" });
    const r = await buyCredits(2, { paidFetch: pay, url: "https://api.libertai.io/libertai/aleph-credits", owner: OWNER });
    expect(r).toEqual({ messageHash: "abc123", paidAtomic: 2_000_000n, tx: "0xtx" });
    const [url, init] = pay.mock.mock.calls[0]!;
    expect(url).toBe("https://api.libertai.io/libertai/aleph-credits");
    expect(init!.method).toBe("POST");
    expect(JSON.parse(String(init!.body))).toEqual({ address: OWNER, amount: 2 });
  });

  it("throws on a non-2xx answer", async () => {
    const pay = fakePaid(async () => json(JSON.stringify({ detail: "nope" }), 500));
    await expect(buyCredits(2, { paidFetch: pay, url: "http://x/", owner: OWNER })).rejects.toThrow(/500/);
  });
});

describe("executeCreditBuy", () => {
  let db: Db;
  beforeEach(() => {
    db = openDb(":memory:");
  });

  it("records a compute_cost row on success", async () => {
    const pay = fakePaid(async () => json(JSON.stringify({ item_hash: "abc123" })), { amountAtomic: 2_000_000n, transaction: "0xtx" });
    const out = await executeCreditBuy({ type: "buy_compute_credits", usd: 2, reason: "" }, { db, env: "mainnet", paidFetch: pay, url: "http://x/", owner: OWNER, decisionId: 7 });
    expect(out).toMatch(/abc123/);
    expect(listEntries(db, "mainnet", 10, 0)).toMatchObject([
      { kind: "compute_cost", chain: "base", asset: "USDC", amount: "-2.000000", usdValue: -2, txId: "0xtx", decisionId: 7, note: "Aleph credits: abc123" },
    ]);
  });

  it("records the cost and rethrows when the call fails after payment", async () => {
    const pay = fakePaid(async () => {
      throw new Error("connection reset");
    }, { amountAtomic: 2_000_000n });
    await expect(
      executeCreditBuy({ type: "buy_compute_credits", usd: 2, reason: "" }, { db, env: "mainnet", paidFetch: pay, url: "http://x/", owner: OWNER, decisionId: 7 }),
    ).rejects.toThrow(/connection reset/);
    expect(listEntries(db, "mainnet", 10, 0)).toMatchObject([{ kind: "compute_cost", chain: "base", asset: "USDC", amount: "-2.000000", usdValue: -2 }]);
  });

  it("writes nothing when nothing was paid", async () => {
    const pay = fakePaid(async () => {
      throw new Error("refused");
    });
    await expect(
      executeCreditBuy({ type: "buy_compute_credits", usd: 2, reason: "" }, { db, env: "mainnet", paidFetch: pay, url: "http://x/", owner: OWNER, decisionId: 7 }),
    ).rejects.toThrow(/refused/);
    expect(listEntries(db, "mainnet", 10, 0)).toEqual([]);
  });
});

describe("compute_cost upstream link", () => {
  const PAY_TO = "0x1111111111111111111111111111111111111111";
  const AGENT = "0x8a78f67eFf03A5900fc2A156A5F0E71247F8FF51" as const;
  const T0 = Date.parse("2026-12-04T10:00:00.000Z");
  const hash = `0x${"7".padStart(64, "0")}` as const;
  const linkerClient = {
    getBlockNumber: async () => 1000n,
    getBlock: async () => ({ timestamp: BigInt(Math.floor((T0 + 60_000) / 1000)) }),
    getLogs: async (a: { fromBlock: bigint; toBlock: bigint }) =>
      950n >= a.fromBlock && 950n <= a.toBlock ? [{ blockNumber: 950n, transactionHash: hash, logIndex: 0, args: { from: AGENT, to: PAY_TO, value: 2_000_000n } }] : [],
  } as unknown as LinkerClient;
  const row = (db: Db) =>
    db.prepare(`SELECT tx_id, explorer_url, link_status, upstream_cost, upstream_pay_to, upstream_tx, upstream_link FROM ledger_entries WHERE kind = 'compute_cost'`).get() as any;

  it("stores the cost and payTo when the endpoint returned no tx, then the linker links it", async () => {
    const db = openDb(":memory:");
    const pay = fakePaid(async () => json(JSON.stringify({ item_hash: "h" })), { amountAtomic: 2_000_000n, payTo: PAY_TO });
    await executeCreditBuy({ type: "buy_compute_credits", usd: 2, reason: "" }, { db, env: "mainnet", paidFetch: pay, url: "http://x/", owner: OWNER, decisionId: 1 });
    expect(row(db)).toEqual({ tx_id: null, explorer_url: null, link_status: "pending", upstream_cost: "2.000000", upstream_pay_to: PAY_TO, upstream_tx: null, upstream_link: "pending" });
    db.prepare(`UPDATE ledger_entries SET ts = ?`).run(new Date(T0).toISOString());
    const linker = createUpstreamLinker({ db, publicClient: linkerClient, address: AGENT, now: () => T0 + 10 * 60_000 });
    expect(await linker.run()).toBe(1);
    expect(row(db)).toMatchObject({ tx_id: hash, explorer_url: `https://basescan.org/tx/${hash}`, link_status: "linked", upstream_tx: hash, upstream_link: "linked" });
  });

  it("keeps a row that has a tx linked and out of the linker", async () => {
    const db = openDb(":memory:");
    const pay = fakePaid(async () => json(JSON.stringify({ item_hash: "h" })), { amountAtomic: 2_000_000n, transaction: "0xtx", payTo: PAY_TO });
    await executeCreditBuy({ type: "buy_compute_credits", usd: 2, reason: "" }, { db, env: "mainnet", paidFetch: pay, url: "http://x/", owner: OWNER, decisionId: 1 });
    db.prepare(`UPDATE ledger_entries SET ts = ?`).run(new Date(T0).toISOString());
    const linker = createUpstreamLinker({ db, publicClient: linkerClient, address: AGENT, now: () => T0 + 10 * 60_000 });
    expect(await linker.run()).toBe(0);
    expect(row(db)).toMatchObject({ tx_id: "0xtx", link_status: "linked", upstream_tx: "0xtx", upstream_link: "linked" });
  });
});

describe("compute_cost in P&L", () => {
  it("counts in costs and the P&L series", async () => {
    const db = openDb(":memory:");
    const pay = fakePaid(async () => json(JSON.stringify({ item_hash: "h" })), { amountAtomic: 2_000_000n, transaction: "0xtx" });
    await executeCreditBuy({ type: "buy_compute_credits", usd: 2, reason: "" }, { db, env: "mainnet", paidFetch: pay, url: "http://x/", owner: OWNER, decisionId: 1 });
    expect(summary(db, "mainnet").costsUsd).toBe(2);
    const s = pnlSeries(db, "mainnet", undefined, false);
    expect(s.points).toMatchObject([{ kind: "compute_cost", label: "Compute (Aleph)", deltaUsd: -2 }]);
  });
});
