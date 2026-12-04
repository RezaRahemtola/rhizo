import { describe, expect, it, vi } from "vitest";
import { executeTransfer } from "../../src/gateway/refunds.js";

describe("executeTransfer", () => {
  const id = (s: string) => ({ toString: () => s });

  it("returns the transaction id after the receipt, which a throttled resubmit can change", async () => {
    const sent = {
      transactionId: id("0.0.1@1.1"),
      getReceipt: vi.fn(async () => {
        sent.transactionId = id("0.0.1@2.2");
      }),
    };
    const tx = { transactionId: id("0.0.1@1.1"), execute: vi.fn(async () => sent) };
    expect(await executeTransfer(tx, {})).toBe("0.0.1@2.2");
  });

  it("attaches the latest id when the receipt fails, and the frozen id when execute fails", async () => {
    const sent = {
      transactionId: id("0.0.1@1.1"),
      getReceipt: vi.fn(async () => {
        sent.transactionId = id("0.0.1@3.3");
        throw new Error("receipt failed");
      }),
    };
    const err1 = await executeTransfer({ transactionId: id("0.0.1@1.1"), execute: async () => sent }, {}).catch((e) => e);
    expect(err1.txId).toBe("0.0.1@3.3");
    const err2 = await executeTransfer(
      {
        transactionId: id("0.0.1@9.9"),
        execute: async () => {
          throw new Error("precheck failed");
        },
      },
      {},
    ).catch((e) => e);
    expect(err2.txId).toBe("0.0.1@9.9");
  });
});
