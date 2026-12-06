import { beforeEach, describe, expect, it } from "vitest";
import { openDb, type Db } from "../../src/db/index.js";
import { createBaseCapitalDetector } from "../../src/base/capital-detect.js";
import type { LinkerClient, TransferFilter } from "../../src/base/upstream-linker.js";
import { recordCapitalEntries } from "../../src/db/capital-entries.js";
import { summary } from "../../src/db/ledger.js";

const AGENT = "0x8a78f67eFf03A5900fc2A156A5F0E71247F8FF51" as const;
const OWNER = "0xAbCdEf0123456789aBcDeF0123456789AbCdEf01";
const STRANGER = "0x3333333333333333333333333333333333333333";
const HEAD = 100_000;
const NOW_S = 1_800_000_000;
// 2 s blocks: block b was mined (HEAD - b) * 2 s before NOW_S.
const tsOf = (b: bigint) => BigInt(NOW_S - (HEAD - Number(b)) * 2);
const hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;

type Log = { block: number; hash: string; from: string; to: string; value: bigint; logIndex?: number };

function stub(logs: Log[]) {
  const calls: { args: TransferFilter; from: bigint; to: bigint }[] = [];
  const eq = (a?: string, b?: string) => a === undefined || a.toLowerCase() === b?.toLowerCase();
  const client = {
    getBlockNumber: async () => BigInt(HEAD),
    getBlock: async ({ blockNumber }: { blockNumber: bigint }) => ({ timestamp: tsOf(blockNumber) }),
    getLogs: async (a: { args: TransferFilter; fromBlock: bigint; toBlock: bigint }) => {
      calls.push({ args: a.args, from: a.fromBlock, to: a.toBlock });
      return logs
        .filter((l) => BigInt(l.block) >= a.fromBlock && BigInt(l.block) <= a.toBlock && eq(a.args.from, l.from) && eq(a.args.to, l.to))
        .map((l) => ({ blockNumber: BigInt(l.block), transactionHash: l.hash, logIndex: l.logIndex ?? 0, args: { from: l.from, to: l.to, value: l.value } }));
    },
  } as unknown as LinkerClient;
  return { client, calls };
}

let db: Db;
beforeEach(() => {
  db = openDb(":memory:");
});
const detector = (client: LinkerClient, extra = {}) =>
  createBaseCapitalDetector({ db, publicClient: client, address: AGENT, ownerAddresses: ["0.0.10975873", OWNER], maxRequests: 1000, ...extra });
const rows = () => db.prepare(`SELECT kind, chain, asset, amount, usd_value, counterparty, tx_id, explorer_url FROM ledger_entries ORDER BY id`).all();

describe("Base owner capital", () => {
  it("records owner -> agent USDC as capital_in", async () => {
    const { client } = stub([{ block: 99_000, hash: hash(1), from: OWNER, to: AGENT, value: 25_000_000n }]);
    expect(await detector(client).run()).toBe(1);
    expect(rows()).toEqual([
      {
        kind: "capital_in",
        chain: "base",
        asset: "USDC",
        amount: "25.000000",
        usd_value: 25,
        counterparty: OWNER.toLowerCase(),
        tx_id: hash(1),
        explorer_url: `https://basescan.org/tx/${hash(1)}`,
      },
    ]);
    expect((db.prepare(`SELECT ts FROM ledger_entries`).get() as { ts: string }).ts).toBe(new Date(Number(tsOf(99_000n)) * 1000).toISOString());
    expect(summary(db, "mainnet").capitalInUsd).toBe(25);
  });

  it("ignores transfers from a non-owner", async () => {
    const { client } = stub([{ block: 99_000, hash: hash(2), from: STRANGER, to: AGENT, value: 5_000_000n }]);
    expect(await detector(client).run()).toBe(0);
    expect(rows()).toEqual([]);
  });

  it("records agent -> owner USDC as capital_out", async () => {
    const { client } = stub([
      { block: 99_100, hash: hash(3), from: AGENT, to: OWNER, value: 4_000_000n },
      { block: 99_200, hash: hash(4), from: AGENT, to: STRANGER, value: 1_000_000n },
    ]);
    expect(await detector(client).run()).toBe(1);
    expect(rows()).toMatchObject([{ kind: "capital_out", amount: "-4.000000", usd_value: -4, counterparty: OWNER.toLowerCase(), tx_id: hash(3) }]);
    expect(summary(db, "mainnet").capitalOutUsd).toBe(4);
  });

  it("is idempotent across runs and keeps a cursor", async () => {
    const { client, calls } = stub([{ block: 99_000, hash: hash(5), from: OWNER, to: AGENT, value: 1_000_000n }]);
    expect(await detector(client).run()).toBe(1);
    const cursor = (db.prepare(`SELECT block FROM base_capital_cursor WHERE env = 'mainnet'`).get() as { block: number }).block;
    // Stops before the last 2 min (60 blocks at 2 s).
    expect(cursor).toBe(HEAD - 60 + 1);
    // First run starts a bounded window behind the head (3 days at 2 s = 129600 blocks, clamped at 0 here).
    expect(calls[0]!.from).toBe(0n);
    calls.length = 0;
    expect(await detector(client).run()).toBe(0);
    // A rerun rescans only the last hour behind the settled head.
    expect(calls[0]!.from).toBe(BigInt(HEAD - 60 - 1800));
    expect(rows()).toHaveLength(1);
  });

  it("starts a fresh enclave's first scan 10 min before the wallet was created", async () => {
    const { client, calls } = stub([
      { block: 60_000, hash: hash(10), from: OWNER, to: AGENT, value: 1_000_000n },
      { block: 98_900, hash: hash(11), from: OWNER, to: AGENT, value: 2_000_000n },
    ]);
    const walletCreatedAtMs = NOW_S * 1000 - 30 * 60_000;
    expect(await detector(client, { walletCreatedAtMs, now: () => NOW_S * 1000 }).run()).toBe(1);
    // (30 + 10) min at 2 s blocks = 1200 blocks behind the head.
    expect(calls[0]!.from).toBe(BigInt(HEAD - 1200));
    expect(rows()).toMatchObject([{ tx_id: hash(11) }]);
  });

  it("never starts a first scan further back than 3 days, even for an older wallet", async () => {
    const head = 300_000;
    const calls: bigint[] = [];
    const client = {
      getBlockNumber: async () => BigInt(head),
      getBlock: async ({ blockNumber }: { blockNumber: bigint }) => ({ timestamp: BigInt(NOW_S - (head - Number(blockNumber)) * 2) }),
      getLogs: async (a: { fromBlock: bigint }) => (calls.push(a.fromBlock), []),
    } as unknown as LinkerClient;
    await detector(client, { walletCreatedAtMs: NOW_S * 1000 - 10 * 24 * 3600_000, now: () => NOW_S * 1000 }).run();
    expect(calls[0]).toBe(BigInt(head - 129_600));
  });

  it("grows its getLogs range back after a failed request", async () => {
    let fail = 1;
    const spans: number[] = [];
    const client = {
      getBlockNumber: async () => BigInt(HEAD),
      getBlock: async ({ blockNumber }: { blockNumber: bigint }) => ({ timestamp: tsOf(blockNumber) }),
      getLogs: async (a: { fromBlock: bigint; toBlock: bigint }) => {
        spans.push(Number(a.toBlock - a.fromBlock) + 1);
        if (fail-- > 0) throw new Error("rate limited");
        return [];
      },
    } as unknown as LinkerClient;
    const d = detector(client, { maxRange: 1000, maxRequests: 8 });
    await expect(d.run()).rejects.toThrow(/rate limited/);
    spans.length = 0;
    await d.run();
    // Two filters per range: 3 ranges at 500, then back to 1000.
    expect(spans).toEqual([500, 500, 500, 500, 500, 500, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000]);
  });

  it("holds back transfers younger than the settle window", async () => {
    const { client } = stub([{ block: HEAD - 10, hash: hash(6), from: OWNER, to: AGENT, value: 1_000_000n }]);
    expect(await detector(client).run()).toBe(0);
  });

  it("skips a transfer already booked by CAPITAL_ENTRIES", async () => {
    const entry = { env: "mainnet", chain: "base", asset: "USDC", amount: "10", tx: hash(7).toUpperCase().replace("0X", "0x"), direction: "in", note: "manual" };
    expect(recordCapitalEntries(db, JSON.stringify([entry]))).toBe(1);
    const { client } = stub([{ block: 99_000, hash: hash(7), from: OWNER, to: AGENT, value: 10_000_000n }]);
    expect(await detector(client).run()).toBe(0);
    expect(rows()).toHaveLength(1);
    // And CAPITAL_ENTRIES does not duplicate a detected transfer.
    const { client: c2 } = stub([{ block: 99_001, hash: hash(8), from: OWNER, to: AGENT, value: 2_000_000n }]);
    expect(await detector(c2).run()).toBe(1);
    expect(recordCapitalEntries(db, JSON.stringify([{ ...entry, tx: hash(8), amount: "2" }]))).toBe(0);
  });

  it("does nothing without an owner EVM address", async () => {
    const { client, calls } = stub([{ block: 99_000, hash: hash(9), from: OWNER, to: AGENT, value: 1n }]);
    expect(await detector(client, { ownerAddresses: ["0.0.10975873"] }).run()).toBe(0);
    expect(calls).toHaveLength(0);
  });
});
