import { describe, expect, it, vi } from "vitest";
import { backfillCapitalRows } from "../../src/db/capital-backfill.js";
import { recordCapitalEntries } from "../../src/db/capital-entries.js";
import { openDb } from "../../src/db/index.js";
import { insertEntry, listEntries } from "../../src/db/ledger.js";

const HASH = "0x" + "d".repeat(64);
const SENDER = "0x1111111111111111111111111111111111111111";

function stubs(fail = false) {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    if (fail) throw new Error("down");
    const url = String(input);
    if (url.includes("/api/v1/transactions/0.0.5-1700000000-123456789"))
      return Response.json({ transactions: [{ nonce: 0, consensus_timestamp: "1700000005.250000000" }] });
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (body.method === "eth_getTransactionByHash") return Response.json({ result: { blockNumber: "0x10", from: SENDER } });
    if (body.method === "eth_getBlockByNumber") return Response.json({ result: { timestamp: "0x65000000" } });
    return new Response("no", { status: 404 });
  }) as unknown as typeof fetch;
}

function seed() {
  const db = openDb(":memory:");
  const base = { env: "mainnet" as const, kind: "capital_in" as const, asset: "USDC", amount: "1", usdValue: 1 };
  insertEntry(db, { ...base, chain: "hedera", txId: "0.0.5@1700000000.123456789" });
  insertEntry(db, { ...base, chain: "base", txId: HASH });
  insertEntry(db, { ...base, chain: "hedera" });
  return db;
}

describe("backfillCapitalRows", () => {
  it("sets on-chain time and Base sender, and is idempotent", async () => {
    const db = seed();
    const fetchImpl = stubs();
    expect(await backfillCapitalRows({ db, baseRpcUrl: "https://rpc.test", fetchImpl })).toBe(2);
    const rows = listEntries(db, "mainnet", 10, 0).sort((a, b) => a.id - b.id);
    expect(rows[0]!.ts).toBe("2023-11-14T22:13:25.250Z");
    expect(rows[1]!.ts).toBe(new Date(0x65000000 * 1000).toISOString());
    expect(rows[1]!.counterparty).toBe(SENDER);
    const calls = (fetchImpl as any).mock.calls.length;
    expect(await backfillCapitalRows({ db, baseRpcUrl: "https://rpc.test", fetchImpl })).toBe(0);
    expect((fetchImpl as any).mock.calls.length).toBe(calls);
  });

  it("keeps the insert time and retries later when lookups fail", async () => {
    const db = seed();
    const before = listEntries(db, "mainnet", 10, 0).map((r) => r.ts);
    expect(await backfillCapitalRows({ db, baseRpcUrl: "https://rpc.test", fetchImpl: stubs(true) })).toBe(0);
    expect(listEntries(db, "mainnet", 10, 0).map((r) => r.ts)).toEqual(before);
    expect(await backfillCapitalRows({ db, baseRpcUrl: "https://rpc.test", fetchImpl: stubs() })).toBe(2);
  });

  it("skips lookups for entries that supply ts and from", async () => {
    const db = openDb(":memory:");
    recordCapitalEntries(
      db,
      JSON.stringify([{ env: "mainnet", chain: "base", asset: "USDC", amount: "2", tx: HASH, direction: "in", ts: "2026-12-03T10:00:00Z", from: SENDER }]),
    );
    const fetchImpl = stubs();
    expect(await backfillCapitalRows({ db, baseRpcUrl: "https://rpc.test", fetchImpl })).toBe(0);
    const r = listEntries(db, "mainnet", 1, 0)[0]!;
    expect(r.ts).toBe("2026-12-03T10:00:00.000Z");
    expect(r.counterparty).toBe(SENDER);
  });
});
