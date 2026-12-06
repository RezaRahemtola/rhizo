import { beforeEach, describe, expect, it } from "vitest";
import { openDb, type Db } from "../../src/db/index.js";
import { createUpstreamLinker, type LinkerClient } from "../../src/base/upstream-linker.js";
import { beginSale, finalizeSale, recordUpstreamLoss } from "../../src/db/sales.js";
import { recordInferenceCost } from "../../src/agent/llm.js";

const AGENT = "0x8a78f67eFf03A5900fc2A156A5F0E71247F8FF51" as const;
const PAY_TO = "0x1111111111111111111111111111111111111111";
const T0 = Date.parse("2026-12-04T10:00:00.000Z");
const hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;

type Log = { block: number; tsMs: number; hash: string; logIndex?: number; to?: string; value: bigint };

function stub(logs: Log[], head = 1000, opts: { failGetLogs?: boolean } = {}) {
  const calls: { from: bigint; to: bigint }[] = [];
  const client = {
    getBlockNumber: async () => BigInt(head),
    getBlock: async ({ blockNumber }: { blockNumber: bigint }) => ({ timestamp: BigInt(Math.floor(logs.find((l) => BigInt(l.block) === blockNumber)!.tsMs / 1000)) }),
    getLogs: async (a: { fromBlock: bigint; toBlock: bigint }) => {
      calls.push({ from: a.fromBlock, to: a.toBlock });
      if (opts.failGetLogs) throw new Error("range too large");
      return logs
        .filter((l) => BigInt(l.block) >= a.fromBlock && BigInt(l.block) <= a.toBlock)
        .map((l) => ({ blockNumber: BigInt(l.block), transactionHash: l.hash, logIndex: l.logIndex ?? 0, args: { from: AGENT, to: l.to ?? PAY_TO, value: l.value } }));
    },
  } as unknown as LinkerClient;
  return { client, calls };
}

let db: Db;
let nowMs: number;
beforeEach(() => {
  db = openDb(":memory:");
  nowMs = T0 + 10 * 60_000;
});

function sale(opts: { id: string; costAtomic: bigint; atMs: number; env?: "testnet" | "mainnet"; payTo?: string }) {
  const env = opts.env ?? "mainnet";
  const id = beginSale(db, { env, payer: "0.0.4242", paidAtomic: 50_000n, customerTx: `0.0.1@${opts.id}.000000001`, requestId: opts.id, model: "m", provider: "libertai", owner: false });
  finalizeSale(db, id, { upstreamCostAtomic: opts.costAtomic, refundAtomic: 0n, upstreamScheme: "upto", ...(opts.payTo ? { upstreamPayTo: opts.payTo } : {}) });
  db.prepare(`UPDATE ledger_entries SET ts = ? WHERE id = ?`).run(new Date(opts.atMs).toISOString(), id);
  return id;
}
const row = (id: number) => db.prepare(`SELECT upstream_tx AS tx, upstream_link AS link, link_status AS ls, upstream_explorer_url AS url FROM ledger_entries WHERE id = ?`).get(id) as any;
const linker = (client: LinkerClient, extra = {}) => createUpstreamLinker({ db, publicClient: client, address: AGENT, now: () => nowMs, maxRange: 2000, ...extra });

describe("upstream linker", () => {
  it("links a sale to the transfer with equal amount inside the window", async () => {
    const id = sale({ id: "1796000000", costAtomic: 1234n, atMs: T0, payTo: PAY_TO });
    const { client } = stub([
      { block: 900, tsMs: T0 + 60_000, hash: hash(1), value: 999n },
      { block: 950, tsMs: T0 + 120_000, hash: hash(2), value: 1234n },
      { block: 960, tsMs: T0 + 120_000, hash: hash(3), value: 1234n, to: "0x2222222222222222222222222222222222222222" },
    ]);
    expect(await linker(client).run()).toBe(1);
    expect(row(id)).toMatchObject({ tx: hash(2), link: "linked", ls: "linked", url: `https://basescan.org/tx/${hash(2)}` });
  });

  it("links a pending agent inference cost and sets its own tx", async () => {
    const id = recordInferenceCost(db, "mainnet", "m", { costAtomic: 4321n, payTo: PAY_TO });
    db.prepare(`UPDATE ledger_entries SET ts = ? WHERE id = ?`).run(new Date(T0).toISOString(), id);
    const { client } = stub([{ block: 950, tsMs: T0 + 60_000, hash: hash(7), value: 4321n }]);
    expect(await linker(client).run()).toBe(1);
    expect(row(id)).toMatchObject({ tx: hash(7), link: "linked", ls: "linked" });
    const r = db.prepare(`SELECT tx_id, explorer_url FROM ledger_entries WHERE id = ?`).get(id) as any;
    expect(r).toEqual({ tx_id: hash(7), explorer_url: `https://basescan.org/tx/${hash(7)}` });
  });

  it.each(["compute_cost", "agent_inference_cost"])("links a %s row booked 200 ms after its transfer", async (kind) => {
    const id = recordInferenceCost(db, "mainnet", "m", { costAtomic: 2500n, payTo: PAY_TO });
    db.prepare(`UPDATE ledger_entries SET kind = ?, ts = ? WHERE id = ?`).run(kind, new Date(T0 + 200).toISOString(), id);
    const { client } = stub([{ block: 950, tsMs: T0, hash: hash(6), value: 2500n }]);
    expect(await linker(client).run()).toBe(1);
    expect(row(id)).toMatchObject({ tx: hash(6), link: "linked", ls: "linked" });
  });

  it("links a pending upstream_cost loss and sets its own tx", async () => {
    const id = recordUpstreamLoss(db, { env: "mainnet", requestId: "r1", costAtomic: 5555n, payTo: PAY_TO, note: "unpaid delivery: h" });
    db.prepare(`UPDATE ledger_entries SET ts = ? WHERE id = ?`).run(new Date(T0).toISOString(), id);
    const { client } = stub([{ block: 950, tsMs: T0 + 60_000, hash: hash(8), value: 5555n }]);
    expect(await linker(client).run()).toBe(1);
    expect(row(id)).toMatchObject({ tx: hash(8), link: "linked", ls: "linked" });
    expect((db.prepare(`SELECT tx_id FROM ledger_entries WHERE id = ?`).get(id) as any).tx_id).toBe(hash(8));
  });

  it("never gives a sale the transfer an upstream_cost loss already holds", async () => {
    recordUpstreamLoss(db, { env: "mainnet", requestId: "r2", costAtomic: 800n, payTo: PAY_TO, tx: hash(9), note: "owed by LibertAI: x" });
    const id = sale({ id: "1796000100", costAtomic: 800n, atMs: T0, payTo: PAY_TO });
    const { client } = stub([{ block: 950, tsMs: T0 + 60_000, hash: hash(9), value: 800n }]);
    expect(await linker(client).run()).toBe(0);
    expect(row(id).link).toBe("pending");
  });

  it("ignores transfers outside [ts, ts + 30 min]", async () => {
    const id = sale({ id: "1796000001", costAtomic: 500n, atMs: T0 });
    nowMs = T0 + 50 * 60_000;
    const { client } = stub([
      { block: 900, tsMs: T0 - 1000, hash: hash(1), value: 500n },
      { block: 950, tsMs: T0 + 31 * 60_000, hash: hash(2), value: 500n },
    ]);
    expect(await linker(client).run()).toBe(0);
    expect(row(id).link).toBe("pending");
  });

  it("links a credit sale booked 40 s after its transfer; an inference sale in that spot stays pending", async () => {
    const credit = sale({ id: "1796000010", costAtomic: 700n, atMs: T0 + 40_000, payTo: PAY_TO });
    db.prepare(`UPDATE ledger_entries SET model = 'aleph-credits' WHERE id = ?`).run(credit);
    const inference = sale({ id: "1796000011", costAtomic: 900n, atMs: T0 + 40_000, payTo: PAY_TO });
    const { client } = stub([
      { block: 940, tsMs: T0, hash: hash(1), value: 700n },
      { block: 941, tsMs: T0, hash: hash(2), value: 900n },
    ]);
    expect(await linker(client).run()).toBe(1);
    expect(row(credit)).toMatchObject({ tx: hash(1), link: "linked" });
    expect(row(inference).link).toBe("pending");
  });

  it("skips sales younger than a minute", async () => {
    const id = sale({ id: "1796000002", costAtomic: 500n, atMs: nowMs - 30_000 });
    const { client } = stub([{ block: 900, tsMs: nowMs - 10_000, hash: hash(1), value: 500n }]);
    expect(await linker(client).run()).toBe(0);
    expect(row(id).link).toBe("pending");
  });

  it("pairs equal-cost sales and transfers oldest to oldest, never reusing a transfer", async () => {
    const a = sale({ id: "1796000003", costAtomic: 700n, atMs: T0 });
    const b = sale({ id: "1796000004", costAtomic: 700n, atMs: T0 + 60_000 });
    const c = sale({ id: "1796000005", costAtomic: 700n, atMs: T0 + 90_000 });
    const { client } = stub([
      { block: 910, tsMs: T0 + 100_000, hash: hash(1), value: 700n },
      { block: 920, tsMs: T0 + 200_000, hash: hash(2), value: 700n },
    ]);
    expect(await linker(client).run()).toBe(2);
    expect(row(a).tx).toBe(hash(1));
    expect(row(b).tx).toBe(hash(2));
    expect(row(c).link).toBe("pending");
    expect(await linker(client).run()).toBe(0);
    expect(row(c).link).toBe("pending");
  });

  it("does not reuse a hash already linked to another sale", async () => {
    const a = sale({ id: "1796000006", costAtomic: 700n, atMs: T0 });
    const { client } = stub([{ block: 910, tsMs: T0 + 100_000, hash: hash(1), value: 700n }]);
    const l = linker(client);
    await l.run();
    const b = sale({ id: "1796000007", costAtomic: 700n, atMs: T0 + 10_000 });
    await l.run();
    expect(row(a).tx).toBe(hash(1));
    expect(row(b).link).toBe("pending");
  });

  it("advances the cursor and scans bounded ranges", async () => {
    sale({ id: "1796000008", costAtomic: 700n, atMs: T0 });
    const { client, calls } = stub([], 1000);
    await linker(client, { maxRange: 400 }).run();
    expect(calls.length).toBeGreaterThan(1);
    expect(calls.every((c) => c.to - c.from < 400n)).toBe(true);
    expect(calls.at(-1)!.to).toBe(1000n);
    const cursor = db.prepare(`SELECT block FROM upstream_link_cursor WHERE env = 'mainnet'`).get() as { block: number };
    expect(cursor.block).toBe(1001);
    const next = stub([], 1010);
    await linker(next.client, { maxRange: 400 }).run();
    // Rescans the recent blocks behind the head, not only from the cursor.
    expect(next.calls[0]!.from).toBe(0n);
  });

  it("measures the block time so a 200 ms chain is scanned back far enough", async () => {
    const id = sale({ id: "1796000012", costAtomic: 700n, atMs: T0 });
    nowMs = T0 + 20 * 60_000;
    const head = 100_000;
    // 200 ms blocks: the sale is 6000 blocks behind the head.
    const tsOf = (b: bigint) => BigInt(Math.floor((nowMs - (head - Number(b)) * 200) / 1000));
    const transferBlock = head - 5990;
    const client = {
      getBlockNumber: async () => BigInt(head),
      getBlock: async ({ blockNumber }: { blockNumber: bigint }) => ({ timestamp: tsOf(blockNumber) }),
      getLogs: async (a: { fromBlock: bigint; toBlock: bigint }) =>
        BigInt(transferBlock) >= a.fromBlock && BigInt(transferBlock) <= a.toBlock
          ? [{ blockNumber: BigInt(transferBlock), transactionHash: hash(12), logIndex: 0, args: { from: AGENT, to: PAY_TO, value: 700n } }]
          : [],
    } as unknown as LinkerClient;
    await linker(client).run();
    expect(row(id).link).toBe("linked");
  });

  it("links a transfer that an earlier pass missed because the RPC returned no logs", async () => {
    const id = sale({ id: "1796000011", costAtomic: 700n, atMs: T0 });
    await linker(stub([], 1000).client).run();
    expect(row(id).link).toBe("pending");
    await linker(stub([{ block: 900, tsMs: T0 + 3000, hash: hash(11), value: 700n }], 1010).client).run();
    expect(row(id).link).toBe("linked");
  });

  it("marks sales unmatched after 24 h once the scan reached the head", async () => {
    const id = sale({ id: "1796000009", costAtomic: 700n, atMs: T0 });
    nowMs = T0 + 25 * 3600_000;
    const { client } = stub([]);
    await linker(client).run();
    expect(row(id).link).toBe("unmatched");
  });

  it("backs off after a failed scan and keeps the sale pending", async () => {
    const id = sale({ id: "1796000010", costAtomic: 700n, atMs: T0 });
    nowMs = T0 + 25 * 3600_000;
    const { client, calls } = stub([], 1000, { failGetLogs: true });
    const l = linker(client);
    await l.run();
    await l.run();
    expect(calls).toHaveLength(1);
    expect(row(id).link).toBe("pending");
  });

  it("grows its getLogs range back after a failed request", async () => {
    sale({ id: "1796000013", costAtomic: 700n, atMs: T0 });
    let fail = 1;
    const spans: number[] = [];
    const client = {
      getBlockNumber: async () => 100_000n,
      getBlock: async ({ blockNumber }: { blockNumber: bigint }) => ({ timestamp: BigInt(Math.floor(nowMs / 1000) - (100_000 - Number(blockNumber)) * 2) }),
      getLogs: async (a: { fromBlock: bigint; toBlock: bigint }) => {
        spans.push(Number(a.toBlock - a.fromBlock) + 1);
        if (fail-- > 0) throw new Error("rate limited");
        return [];
      },
    } as unknown as LinkerClient;
    const l = linker(client, { maxRange: 100, maxRequests: 6 });
    await l.run();
    spans.length = 0;
    // Past the 1 min backoff.
    nowMs += 2 * 60_000;
    await l.run();
    expect(spans).toEqual([50, 50, 50, 100, 100, 100]);
  });

  it("on a fresh database with no pending sale, starts at the head", async () => {
    const { client, calls } = stub([], 1000);
    await linker(client).run();
    expect(calls).toHaveLength(0);
    const cursor = db.prepare(`SELECT block FROM upstream_link_cursor WHERE env = 'mainnet'`).get() as { block: number };
    expect(cursor.block).toBe(1001);
  });

  it("ignores testnet sales", async () => {
    const id = sale({ id: "1796000011", costAtomic: 700n, atMs: T0, env: "testnet" });
    const { client, calls } = stub([{ block: 910, tsMs: T0 + 100_000, hash: hash(1), value: 700n }]);
    expect(await linker(client).run()).toBe(0);
    expect(calls).toHaveLength(0);
    expect(row(id).link).toBe("pending");
  });
});
