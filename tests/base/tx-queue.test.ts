import { describe, expect, it } from "vitest";
import { createAaveExecutor, type BaseWallet } from "../../src/base/aave-exec.js";
import { createEthSwapExecutor } from "../../src/base/eth-swap.js";
import { createBaseNonces, createBaseTxQueue } from "../../src/base/tx-queue.js";
import { openDb } from "../../src/db/index.js";

describe("shared Base tx queue", () => {
  it("runs a supply and a swap started together one after the other", async () => {
    const entered: string[] = [];
    const gates: (() => void)[] = [];
    // Every executor call starts with a gas-price read; 1 gwei is over the cap, so each call ends right after it.
    const wallet = {
      address: "0x1111111111111111111111111111111111111111",
      publicClient: {
        getGasPrice: () => {
          entered.push(`call ${entered.length + 1}`);
          return new Promise<bigint>((r) => gates.push(() => r(1_000_000_000n)));
        },
      },
      walletClient: { writeContract: async () => Promise.reject(new Error("no sends in this test")) },
    } as unknown as BaseWallet;
    const db = openDb(":memory:");
    const queue = createBaseTxQueue();
    const ethUsd = async () => 2000;
    const aave = createAaveExecutor({ db, env: "mainnet", wallet, limits: { maxBaseGasGwei: 0.05 }, ethUsd, queue, log: () => {} });
    const swap = createEthSwapExecutor({ db, env: "mainnet", wallet, limits: { maxBaseGasGwei: 0.05, maxPriceDeviation: 0.02, slippage: 0.01 }, ethUsd, queue, log: () => {} });

    const supplied = aave.supply(1).catch((e: Error) => e.message);
    const swapped = swap.swap(0.5).catch((e: Error) => e.message);
    await new Promise((r) => setTimeout(r, 10));
    expect(entered).toEqual(["call 1"]);
    gates[0]!();
    expect(await supplied).toMatch(/gas price/);
    await new Promise((r) => setTimeout(r, 10));
    expect(entered).toEqual(["call 1", "call 2"]);
    gates[1]!();
    expect(await swapped).toMatch(/gas price/);
  });

  it("runs the next call after a failed one", async () => {
    const q = createBaseTxQueue();
    const order: string[] = [];
    const a = q(async () => {
      order.push("a");
      throw new Error("boom");
    });
    const b = q(async () => (order.push("b"), "ok"));
    await expect(a).rejects.toThrow("boom");
    expect(await b).toBe("ok");
    expect(order).toEqual(["a", "b"]);
  });
});

describe("Base nonces", () => {
  it("reads the pending nonce once, then hands out n, n+1, ...", async () => {
    let reads = 0;
    const nonces = createBaseNonces(async () => (reads++, 5));
    const used: number[] = [];
    for (let i = 0; i < 3; i++) await nonces(async (n) => used.push(n));
    expect(used).toEqual([5, 6, 7]);
    expect(reads).toBe(1);
  });

  it("re-reads after a failed send and rethrows its error", async () => {
    const chain = [5, 5];
    let reads = 0;
    const nonces = createBaseNonces(async () => chain[reads++]!);
    await expect(nonces(async () => Promise.reject(new Error("nonce too low")))).rejects.toThrow("nonce too low");
    const used: number[] = [];
    await nonces(async (n) => used.push(n));
    expect(used).toEqual([5]);
    expect(reads).toBe(2);
  });
});
