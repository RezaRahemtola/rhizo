import { beforeEach, describe, expect, it } from "vitest";
import { isOwner, reclassifyOwnerPayments, settlementEntry } from "../../src/db/capital.js";
import { openDb, type Db } from "../../src/db/index.js";
import { encodeLedger } from "../../src/hcs/encode.js";
import { insertEntry, listEntries, setHcsSeq, summary, unpublished } from "../../src/db/ledger.js";

const OWNER = "0.0.11715390";
const EVM = "0xAbCdEf0123456789aBcDeF0123456789abcdef01";
const settlement = (payer: string) => ({
  env: "mainnet" as const,
  amount: "0.002000",
  payer,
  txId: "0.0.9@1.1",
  explorerUrl: "https://hashscan.io/x",
  requestId: "r1",
});

describe("isOwner", () => {
  it("matches hedera ids exactly and evm addresses case-insensitively", () => {
    expect(isOwner([OWNER, EVM], OWNER)).toBe(true);
    expect(isOwner([OWNER], "0.0.1171539")).toBe(false);
    expect(isOwner([EVM], EVM.toLowerCase())).toBe(true);
    expect(isOwner([EVM.toLowerCase()], EVM.toUpperCase().replace("0X", "0x"))).toBe(true);
    expect(isOwner([], OWNER)).toBe(false);
    expect(isOwner([OWNER], null)).toBe(false);
  });
});

describe("settlementEntry", () => {
  it("records owner payers as owner_revenue with a note", () => {
    const e = settlementEntry(settlement(OWNER), [OWNER]);
    expect(e).toMatchObject({ kind: "owner_revenue", note: "owner payment", counterparty: OWNER, amount: "0.002000" });
  });
  it("records other payers as revenue", () => {
    const e = settlementEntry(settlement("0.0.5"), [OWNER]);
    expect(e.kind).toBe("revenue");
    expect(e.note).toBeUndefined();
  });
});

describe("reclassifyOwnerPayments", () => {
  let db: Db;
  const add = (kind: "revenue" | "capital_in", counterparty: string, note?: string) =>
    insertEntry(db, { env: "mainnet", kind, chain: "hedera", asset: "USDC", amount: "0.002", usdValue: 0.002, counterparty, note, txId: "0.0.9@1.1" });
  beforeEach(() => {
    db = openDb(":memory:");
  });

  it("moves owner revenue to owner_revenue and is idempotent", () => {
    add("revenue", OWNER);
    add("revenue", OWNER);
    add("revenue", "0.0.5");
    expect(reclassifyOwnerPayments(db, [OWNER])).toBe(2);
    expect(reclassifyOwnerPayments(db, [OWNER])).toBe(0);
    const s = summary(db, "mainnet");
    expect(s.revenueUsd).toBe(0.002);
    expect(s.paidRequests).toBe(1);
    expect(s.uniquePayers).toBe(1);
    expect(s.ownerRevenueUsd).toBe(0.004);
    expect(s.ownerRequests).toBe(2);
    expect(s.capitalInUsd).toBe(0);
    expect(s.netUsd).toBe(0.002);
    const rows = listEntries(db, "mainnet", 10, 0).filter((r) => r.kind === "owner_revenue");
    expect(rows.map((r) => r.note)).toEqual(["reclassified: owner revenue", "reclassified: owner revenue"]);
  });

  it("re-queues published rows with a correction ref and leaves unpublished ones plain", () => {
    const a = add("revenue", OWNER);
    const b = add("revenue", OWNER);
    setHcsSeq(db, "ledger_entries", a, "0.0.77", 12);
    reclassifyOwnerPayments(db, [OWNER]);
    const queued = unpublished(db, "ledger_entries", 10);
    const re = queued.find((r) => r.id === a)!;
    expect(re.note).toBe("reclassified: owner revenue (was 0.0.77#12)");
    expect(JSON.parse(encodeLedger(re))).toMatchObject({ t: "owner_revenue", corr: "0.0.77#12" });
    const other = queued.find((r) => r.id === b)!;
    expect(other.note).toBe("reclassified: owner revenue");
    expect(JSON.parse(encodeLedger(other)).corr).toBeUndefined();
  });

  it("migrates capital_in rows from the earlier classification using their current hcs ref", () => {
    const pub = add("capital_in", OWNER, "reclassified: owner payment (was 0.0.77#1)");
    setHcsSeq(db, "ledger_entries", pub, "0.0.77", 3);
    const pending = add("capital_in", OWNER, "reclassified: owner payment (was 0.0.77#2)");
    const fresh = add("capital_in", OWNER, "owner payment");
    const real = add("capital_in", "0.0.1", "initial funding");
    const stranger = add("capital_in", "0.0.5", "owner payment foo");
    const noCounterparty = insertEntry(db, { env: "mainnet", kind: "capital_in", chain: "base", asset: "USDC", amount: "1", usdValue: 1, txId: "0xabc", note: "owner payment foo" });
    expect(reclassifyOwnerPayments(db, [OWNER])).toBe(3);
    const byId = Object.fromEntries(listEntries(db, "mainnet", 10, 0).map((r) => [r.id, r]));
    expect(byId[pub]).toMatchObject({ kind: "owner_revenue", note: "reclassified: owner revenue (was 0.0.77#3)", hcsSeq: null });
    expect(JSON.parse(encodeLedger(byId[pub]!))).toMatchObject({ t: "owner_revenue", corr: "0.0.77#3" });
    expect(byId[pending]!.note).toBe("reclassified: owner revenue (was 0.0.77#2)");
    expect(byId[fresh]).toMatchObject({ kind: "owner_revenue", note: "reclassified: owner revenue" });
    expect(byId[real]!.kind).toBe("capital_in");
    expect(byId[stranger]!.kind).toBe("capital_in");
    expect(byId[noCounterparty]!.kind).toBe("capital_in");
  });
});
