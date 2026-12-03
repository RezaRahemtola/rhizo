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

  it("re-queues published rows with a correction ref and leaves unpublished ones plain", () => {
    const [first] = listEntries(db, "mainnet", 10, 0).filter((r) => r.counterparty === OWNER).reverse();
    setHcsSeq(db, "ledger_entries", first!.id, "0.0.77", 12);
    reclassifyOwnerPayments(db, [OWNER]);
    const queued = unpublished(db, "ledger_entries", 10).filter((r) => r.kind === "capital_in");
    expect(queued).toHaveLength(2);
    const re = queued.find((r) => r.id === first!.id)!;
    expect(re.note).toBe("reclassified: owner payment (was 0.0.77#12)");
    const msg = JSON.parse(encodeLedger(re));
    expect(msg).toMatchObject({ t: "capital_in", corr: "0.0.77#12" });
    const other = queued.find((r) => r.id !== first!.id)!;
    expect(other.note).toBe("reclassified: owner payment");
    expect(JSON.parse(encodeLedger(other)).corr).toBeUndefined();
  });
});
