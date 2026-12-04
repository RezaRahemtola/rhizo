import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb, type Db } from "../../src/db/index.js";
import { getDecision, insertDecision } from "../../src/db/decisions.js";
import { insertEntry, listEntries, unpublished } from "../../src/db/ledger.js";
import { publishDecisionNow, startPublisher } from "../../src/hcs/publisher.js";

const topics = {
  testnet: { ledgerTopic: "0.0.100", decisionsTopic: "0.0.101" },
  mainnet: { ledgerTopic: "0.0.200", decisionsTopic: "0.0.201" },
};
const entry = { env: "testnet" as const, kind: "revenue" as const, chain: "hedera", asset: "USDC", amount: "0.002000", usdValue: 0.002 };

let db: Db;
let stop: (() => void) | undefined;
beforeEach(() => {
  vi.useFakeTimers();
  db = openDb(":memory:");
});
afterEach(() => {
  stop?.();
  stop = undefined;
  vi.useRealTimers();
});

function counterSubmit() {
  const seqs = new Map<string, number>();
  const calls: { topic: string; msg: string }[] = [];
  const submit = async (topic: string, msg: string) => {
    calls.push({ topic, msg });
    const n = (seqs.get(topic) ?? 0) + 1;
    seqs.set(topic, n);
    return n;
  };
  return { submit, calls };
}

describe("startPublisher", () => {
  it("retries after a failure, writes hcs_seq and keeps order", async () => {
    const a = insertEntry(db, entry);
    const b = insertEntry(db, entry);
    const order: number[] = [];
    let failed = false;
    let seq = 0;
    const submit = async (_t: string, msg: string) => {
      if (!failed) {
        failed = true;
        throw new Error("boom");
      }
      order.push(JSON.parse(msg).id);
      return ++seq;
    };
    stop = startPublisher({ db, submit, topics, intervalMs: 5000 });
    await vi.advanceTimersByTimeAsync(0);
    expect(listEntries(db, "testnet", 10, 0).every((r) => r.hcsSeq === null)).toBe(true);
    await vi.advanceTimersByTimeAsync(5000);
    const rows = listEntries(db, "testnet", 10, 0).reverse();
    expect(rows.map((r) => [r.id, r.hcsSeq, r.hcsTopic])).toEqual([
      [a, 1, "0.0.100"],
      [b, 2, "0.0.100"],
    ]);
    expect(order).toEqual([a, b]);
  });

  it("routes rows by env and skips envs without topics", async () => {
    insertEntry(db, entry);
    insertEntry(db, { ...entry, env: "mainnet" });
    const { submit, calls } = counterSubmit();
    stop = startPublisher({ db, submit, topics: { testnet: topics.testnet }, intervalMs: 5000 });
    await vi.advanceTimersByTimeAsync(0);
    expect(calls.map((c) => c.topic)).toEqual(["0.0.100"]);
    expect(listEntries(db, "mainnet", 10, 0)[0]!.hcsSeq).toBeNull();
  });
});

describe("publishDecisionNow", () => {
  it("publishes once even when called while the poller runs", async () => {
    const id = insertDecision(db, { cycleId: "c", env: "testnet", action: "hold" });
    const { submit, calls } = counterSubmit();
    stop = startPublisher({ db, submit, topics, intervalMs: 5000 });
    const [s1, s2] = await Promise.all([publishDecisionNow(id), publishDecisionNow(id)]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(s1).toBe(1);
    expect(s2).toBe(1);
    expect(calls.filter((c) => c.topic === "0.0.101")).toHaveLength(1);
    expect(getDecision(db, id)).toMatchObject({ hcsSeq: 1, hcsTopic: "0.0.101" });
  });

  it("publishes earlier unpublished decisions first", async () => {
    const first = insertDecision(db, { cycleId: "c", env: "testnet", action: "a" });
    const second = insertDecision(db, { cycleId: "c", env: "testnet", action: "b" });
    const { submit, calls } = counterSubmit();
    stop = startPublisher({ db, submit, topics, intervalMs: 60_000 });
    expect(await publishDecisionNow(second)).toBe(2);
    expect(calls.map((c) => JSON.parse(c.msg).id).filter((x) => x === first || x === second)).toEqual([first, second]);
  });

  it("rejects and leaves the row unpublished when submit fails", async () => {
    const id = insertDecision(db, { cycleId: "c", env: "testnet", action: "a" });
    stop = startPublisher({ db, submit: async () => { throw new Error("down"); }, topics, intervalMs: 60_000 });
    await expect(publishDecisionNow(id)).rejects.toThrow();
    expect(getDecision(db, id)!.hcsSeq).toBeNull();
  });
});

describe("robustness", () => {
  it("does not let rows of an unconfigured env starve a configured one", async () => {
    for (let i = 0; i < 100; i++) insertEntry(db, { ...entry, env: "mainnet" });
    const id = insertEntry(db, entry);
    const { submit, calls } = counterSubmit();
    stop = startPublisher({ db, submit, topics: { testnet: topics.testnet }, intervalMs: 5000 });
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(1);
    expect(listEntries(db, "testnet", 10, 0).find((r) => r.id === id)!.hcsSeq).toBe(1);
  });

  it("gives up on a row failing permanently 5 times and publishes the next", async () => {
    const bad = insertEntry(db, entry);
    const good = insertEntry(db, entry);
    const submit = async (_t: string, msg: string) => {
      if (JSON.parse(msg).id === bad) throw new Error("MESSAGE_SIZE_TOO_LARGE");
      return 1;
    };
    stop = startPublisher({ db, submit, topics, intervalMs: 5000 });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(5000 * 4);
    const rows = listEntries(db, "testnet", 10, 0);
    expect(rows.find((r) => r.id === good)!.hcsSeq).toBeNull();
    await vi.advanceTimersByTimeAsync(5000);
    const after = listEntries(db, "testnet", 10, 0);
    expect(after.find((r) => r.id === bad)).toMatchObject({ hcsSeq: null });
    expect(after.find((r) => r.id === good)!.hcsSeq).toBe(1);
    expect(unpublished(db, "ledger_entries", 10).map((r) => r.id)).toEqual([]);
    const err = db.prepare("SELECT hcs_error FROM ledger_entries WHERE id = ?").get(bad) as { hcs_error: string };
    expect(err.hcs_error).toContain("MESSAGE_SIZE_TOO_LARGE");
  });

  it("never gives up on systemic errors such as INVALID_SIGNATURE", async () => {
    const id = insertEntry(db, entry);
    let calls = 0;
    const submit = async (): Promise<number> => {
      if (++calls <= 10) throw new Error("INVALID_SIGNATURE");
      return 1;
    };
    stop = startPublisher({ db, submit, topics, intervalMs: 5000 });
    await vi.advanceTimersByTimeAsync(5000 * 9);
    expect(calls).toBe(10);
    const row = db.prepare("SELECT hcs_error, hcs_seq FROM ledger_entries WHERE id = ?").get(id) as { hcs_error: string | null; hcs_seq: number | null };
    expect(row).toEqual({ hcs_error: null, hcs_seq: null });
    await vi.advanceTimersByTimeAsync(5000);
    expect(listEntries(db, "testnet", 10, 0)[0]!.hcsSeq).toBe(1);
  });

  it("treats a submit timeout as a failed attempt and retries", async () => {
    const id = insertEntry(db, entry);
    let calls = 0;
    const submit = (): Promise<number> => (++calls === 1 ? new Promise(() => {}) : Promise.resolve(1));
    stop = startPublisher({ db, submit, topics, intervalMs: 5000, submitTimeoutMs: 1000 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(listEntries(db, "testnet", 10, 0).find((r) => r.id === id)!.hcsSeq).toBeNull();
    await vi.advanceTimersByTimeAsync(5000);
    expect(listEntries(db, "testnet", 10, 0).find((r) => r.id === id)!.hcsSeq).toBe(1);
  });

  it("publishDecisionNow works with 60 other unpublished decisions", async () => {
    for (let i = 0; i < 60; i++) insertDecision(db, { cycleId: "c", env: "testnet", action: "a" });
    const id = insertDecision(db, { cycleId: "c", env: "testnet", action: "target" });
    const { submit } = counterSubmit();
    stop = startPublisher({ db, submit, topics, intervalMs: 60_000 });
    expect(await publishDecisionNow(id)).toBe(61);
    expect(getDecision(db, id)!.hcsSeq).toBe(61);
  });
});

describe("submit transaction id", () => {
  it("stores hcs_tx when submit reports it", async () => {
    const id = insertEntry(db, entry);
    const submit = async () => ({ seq: 1, txId: "0.0.9@5.000000001" });
    stop = startPublisher({ db, submit, topics, intervalMs: 5000 });
    await vi.advanceTimersByTimeAsync(0);
    expect((db.prepare(`SELECT hcs_tx FROM ledger_entries WHERE id = ?`).get(id) as { hcs_tx: string }).hcs_tx).toBe("0.0.9@5.000000001");
  });
});
