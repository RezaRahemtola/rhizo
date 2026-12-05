import { beforeEach, describe, expect, it } from "vitest";
import { AAVE_POOL } from "../../src/base/aave.js";
import { aavePrincipalUsd, aaveYieldUsd, baseOutflowPerDayUsd, lastAutoEthTopUpAt, lastDefiAt, lpBasisUsd } from "../../src/db/defi.js";
import { insertDecision } from "../../src/db/decisions.js";
import { openDb, type Db } from "../../src/db/index.js";
import { insertEntry, type LedgerEntryInput } from "../../src/db/ledger.js";
import { beginSale, finalizeSale } from "../../src/db/sales.js";

const NOW = Date.parse("2026-12-05T12:00:00.000Z");
const day = (n: number) => new Date(NOW - n * 86_400_000).toISOString();
const PAIR = "0.0.1462797";

let db: Db;
beforeEach(() => {
  db = openDb(":memory:");
});

const row = (e: Partial<LedgerEntryInput>): LedgerEntryInput => ({
  env: "mainnet",
  kind: "transfer",
  chain: "base",
  asset: "USDC",
  amount: "0",
  usdValue: 0,
  ...e,
});

describe("aave books", () => {
  it("principal = supplies minus withdrawn principal", () => {
    insertEntry(db, row({ amount: "-10.000000", usdValue: -10, counterparty: AAVE_POOL }));
    insertEntry(db, row({ amount: "-5.000000", usdValue: -5, counterparty: AAVE_POOL }));
    insertEntry(db, row({ amount: "7.500000", usdValue: 7.5, counterparty: AAVE_POOL }));
    insertEntry(db, row({ amount: "-99.000000", usdValue: -99, counterparty: "0xother" }));
    insertEntry(db, row({ env: "testnet", amount: "-99.000000", usdValue: -99, counterparty: AAVE_POOL }));
    expect(aavePrincipalUsd(db, "mainnet")).toBe(7.5);
  });

  it("yield sums yield rows of the pool only", () => {
    insertEntry(db, row({ kind: "yield", amount: "0.020000", usdValue: 0.02, counterparty: AAVE_POOL }));
    insertEntry(db, row({ kind: "yield", amount: "0.010000", usdValue: 0.01, counterparty: AAVE_POOL }));
    insertEntry(db, row({ kind: "yield", amount: "5", usdValue: 5, counterparty: PAIR }));
    expect(aaveYieldUsd(db, "mainnet")).toBeCloseTo(0.03, 9);
  });
});

describe("lpBasisUsd", () => {
  it("is minus the transfers with the pair", () => {
    insertEntry(db, row({ chain: "hedera", usdValue: -2, counterparty: PAIR }));
    insertEntry(db, row({ chain: "hedera", usdValue: -1, counterparty: PAIR }));
    insertEntry(db, row({ chain: "hedera", usdValue: 1.5, counterparty: PAIR }));
    insertEntry(db, row({ chain: "hedera", usdValue: -7, counterparty: "0.0.9" }));
    expect(lpBasisUsd(db, "mainnet", PAIR)).toBe(1.5);
  });
});

describe("baseOutflowPerDayUsd", () => {
  it("counts sale upstream, inference and compute over 7 days", () => {
    const s1 = beginSale(db, { env: "mainnet", payer: "0xa", paidAtomic: 9000n, customerTx: "0x1", requestId: "a", model: "m", provider: "p", owner: false });
    finalizeSale(db, s1, { upstreamCostAtomic: 700_000n, refundAtomic: 0n });
    insertEntry(db, row({ kind: "agent_inference_cost", amount: "-0.700000", usdValue: -0.7 }));
    insertEntry(db, row({ kind: "compute_cost", amount: "-0.700000", usdValue: -0.7 }));
    insertEntry(db, row({ kind: "compute_cost", amount: "-5.000000", usdValue: -5, ts: day(8) }));
    insertEntry(db, row({ kind: "trading_fee", asset: "ETH", amount: "-0.000001", usdValue: -3 }));
    expect(baseOutflowPerDayUsd(db, "mainnet", NOW)).toBeCloseTo(0.3, 6);
  });

  it("is 0 without outflows", () => {
    expect(baseOutflowPerDayUsd(db, "mainnet", NOW)).toBe(0);
  });
});

describe("lastDefiAt", () => {
  const dec = (action: string, outcome: string, ts: string, env: "mainnet" | "testnet" = "mainnet") =>
    insertDecision(db, { cycleId: "c", env, action, outcome, ts });

  it("counts executed and failed, not rejected", () => {
    dec("aave_supply", "executed: supplied", day(3));
    dec("aave_supply", "failed: revert", day(2));
    dec("aave_supply", "rejected: cooldown", day(1));
    dec("aave_withdraw", "executed: withdrew", day(5));
    expect(lastDefiAt(db, "mainnet", "aave_supply")).toBe(day(2));
    expect(lastDefiAt(db, "mainnet", "aave_withdraw")).toBe(day(5));
    expect(lastDefiAt(db, "mainnet", "swap_usdc_to_eth")).toBeNull();
  });

  it("is scoped to the env", () => {
    dec("aave_supply", "executed: x", day(1), "testnet");
    expect(lastDefiAt(db, "mainnet", "aave_supply")).toBeNull();
  });
});

describe("lastAutoEthTopUpAt", () => {
  it("is the latest base swap whose note starts with auto top-up", () => {
    insertEntry(db, row({ kind: "swap", asset: "ETH", note: "auto top-up", ts: day(3) }));
    insertEntry(db, row({ kind: "swap", asset: "ETH", note: "auto top-up: $1", ts: day(2) }));
    insertEntry(db, row({ kind: "swap", asset: "ETH", note: "agent swap", ts: day(1) }));
    insertEntry(db, row({ kind: "swap", chain: "hedera", asset: "HBAR", note: "auto top-up", ts: day(0.5) }));
    expect(lastAutoEthTopUpAt(db, "mainnet")).toBe(day(2));
  });

  it("is null without one", () => {
    expect(lastAutoEthTopUpAt(db, "mainnet")).toBeNull();
  });
});
