import { beforeEach, describe, expect, it, vi } from "vitest";
import { openDb, type Db } from "../../src/db/index.js";
import { listEntries, summary } from "../../src/db/ledger.js";
import { REFUND_FEE_ATOMIC, recordUpstreamCost, settleRefund } from "../../src/gateway/refunds.js";

const PAYER = "0.0.4242";
let db: Db;
beforeEach(() => {
  db = openDb(":memory:");
});

const input = (over: Partial<Parameters<typeof settleRefund>[2]> = {}) => ({
  env: "mainnet" as const,
  payer: PAYER,
  paidAtomic: 20000n,
  upstreamCostAtomic: 5000n,
  requestId: "r1",
  owner: false,
  ...over,
});

describe("settleRefund", () => {
  it("refunds paid minus ceil(cost * 1.2) minus the fee, once, to the payer", async () => {
    const send = vi.fn(async () => "0.0.1@100.5");
    const out = await settleRefund(db, send, input());
    expect(REFUND_FEE_ATOMIC).toBe(1000n);
    expect(out).toMatchObject({ chargeAtomic: 6000n, refundAtomic: 13000n, txId: "0.0.1@100.5" });
    expect(send).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledWith("mainnet", PAYER, 13000n);
    const [row] = listEntries(db, "mainnet", 10, 0);
    expect(row).toMatchObject({
      kind: "refund",
      chain: "hedera",
      amount: "-0.013000",
      usdValue: -0.013,
      counterparty: PAYER,
      txId: "0.0.1@100.5",
      explorerUrl: "https://hashscan.io/mainnet/transaction/0.0.1-100-5",
      linkStatus: "linked",
      requestId: "r1",
    });
  });

  it("does not send when the refund is not positive", async () => {
    const send = vi.fn(async () => "x");
    const out = await settleRefund(db, send, input({ paidAtomic: 6000n }));
    expect(out.refundAtomic).toBe(0n);
    expect(send).not.toHaveBeenCalled();
    expect(listEntries(db, "mainnet", 10, 0)).toHaveLength(0);
  });

  it("records refund_owed and does not throw when sending fails", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const send = vi.fn(async () => {
      throw new Error("INSUFFICIENT_TOKEN_BALANCE");
    });
    const out = await settleRefund(db, send, input());
    expect(out.owed).toBe(true);
    const [row] = listEntries(db, "mainnet", 10, 0);
    expect(row).toMatchObject({ kind: "refund", amount: "-0.013000", note: "refund_owed", linkStatus: "pending", txId: null });
    err.mockRestore();
  });

  it("keeps the transaction id on an owed refund when the transfer may have been submitted", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const send = vi.fn(async () => {
      throw Object.assign(new Error("receipt timeout"), { txId: "0.0.5678@7.8" });
    });
    await settleRefund(db, send, input());
    const [row] = listEntries(db, "mainnet", 10, 0);
    expect(row).toMatchObject({ note: "refund_owed", linkStatus: "pending", txId: "0.0.5678@7.8" });
    err.mockRestore();
  });

  it("marks refunds to owner payers so they reduce owner revenue, not revenue", async () => {
    await settleRefund(db, async () => "0.0.1@1.1", input({ owner: true }));
    const [row] = listEntries(db, "mainnet", 10, 0);
    expect(row!.note).toBe("owner payment");
    db.prepare(
      `INSERT INTO ledger_entries (ts, env, kind, chain, asset, amount, usd_value, link_status) VALUES ('t','mainnet','owner_revenue','hedera','USDC','0.020000',0.02,'linked')`,
    ).run();
    const s = summary(db, "mainnet");
    expect(s.revenueUsd).toBe(0);
    expect(s.ownerRevenueUsd).toBe(0.007);
  });
});

describe("recordUpstreamCost", () => {
  it("links a settled payment to its Base transaction", () => {
    recordUpstreamCost(db, {
      env: "mainnet",
      requestId: "r1",
      provider: "blockrun",
      model: "anthropic/claude-haiku-4.5",
      costAtomic: 2264n,
      payTo: "0xe9030014F5DAe217d0A152f02A043567b16c1aBf",
      transaction: "0xabc",
    });
    expect(listEntries(db, "mainnet", 10, 0)[0]).toMatchObject({
      kind: "upstream_cost",
      chain: "base",
      asset: "USDC",
      amount: "-0.002264",
      usdValue: -0.002264,
      txId: "0xabc",
      explorerUrl: "https://basescan.org/tx/0xabc",
      linkStatus: "linked",
      counterparty: "0xe9030014F5DAe217d0A152f02A043567b16c1aBf",
      note: "blockrun anthropic/claude-haiku-4.5",
    });
  });

  it("leaves a computed cost without a transaction pending", () => {
    recordUpstreamCost(db, {
      env: "mainnet",
      requestId: "r2",
      provider: "libertai",
      model: "zai/glm-5.3-flash",
      costAtomic: 5000n,
      payTo: "0x48E5A3e497D0C092D5B0Ba22B5A86ADA94227DFa",
    });
    expect(listEntries(db, "mainnet", 10, 0)[0]).toMatchObject({ amount: "-0.005000", txId: null, linkStatus: "pending" });
  });
});
