import { beforeEach, describe, expect, it } from "vitest";
import { isOwner, reclassifyOwnerPayments, settlementEntry } from "../../src/db/capital.js";
import { openDb, type Db } from "../../src/db/index.js";
import { insertEntry, listEntries, summary } from "../../src/db/ledger.js";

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
  it("records owner payers as capital_in with a note", () => {
    const e = settlementEntry(settlement(OWNER), [OWNER]);
    expect(e).toMatchObject({ kind: "capital_in", note: "owner payment", counterparty: OWNER, amount: "0.002000" });
  });
  it("records other payers as revenue", () => {
    const e = settlementEntry(settlement("0.0.5"), [OWNER]);
    expect(e.kind).toBe("revenue");
    expect(e.note).toBeUndefined();
  });
});

describe("reclassifyOwnerPayments", () => {
  let db: Db;
  beforeEach(() => {
    db = openDb(":memory:");
    for (const payer of [OWNER, OWNER, "0.0.5"]) {
      insertEntry(db, { env: "mainnet", kind: "revenue", chain: "hedera", asset: "USDC", amount: "0.002", usdValue: 0.002, counterparty: payer });
    }
  });

  it("moves owner revenue to capital_in and is idempotent", () => {
    expect(reclassifyOwnerPayments(db, [OWNER])).toBe(2);
    expect(reclassifyOwnerPayments(db, [OWNER])).toBe(0);
    const s = summary(db, "mainnet");
    expect(s.revenueUsd).toBe(0.002);
    expect(s.paidRequests).toBe(1);
    expect(s.uniquePayers).toBe(1);
    expect(s.capitalInUsd).toBe(0.004);
    const rows = listEntries(db, "mainnet", 10, 0).filter((r) => r.kind === "capital_in");
    expect(rows.map((r) => r.note)).toEqual(["reclassified: owner payment", "reclassified: owner payment"]);
  });
});
