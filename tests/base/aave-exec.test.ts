import { encodeAbiParameters, encodeEventTopics, erc20Abi, maxUint256, type Log } from "viem";
import { beforeEach, describe, expect, it } from "vitest";
import { A_BAS_USDC, AAVE_GAS, AAVE_GAS_LIMIT, AAVE_POOL } from "../../src/base/aave.js";
import { bookBaseGas, createAaveExecutor, waitForBaseReceipt, type BaseWallet } from "../../src/base/aave-exec.js";
import { BASE_USDC } from "../../src/base/balance.js";
import type { baseAccount } from "../../src/base/wallet.js";
import { aavePrincipalUsd, aaveYieldUsd } from "../../src/db/defi.js";
import { openDb, type Db } from "../../src/db/index.js";
import { listEntries } from "../../src/db/ledger.js";

const ME = "0x1111111111111111111111111111111111111111" as const;
const ETH_USD = 2000;
const GAS = { gasUsed: 100_000n, effectiveGasPrice: 6_000_000n, l1Fee: 400_000_000_000n };

type Chain = {
  usdc: bigint;
  aToken: bigint;
  config: bigint;
  gasPrice: bigint;
  revert: Set<string>;
  throwOn: Set<string>;
  /** Withdraw receipts carry the USDC Transfer log. */
  emitLogs: boolean;
  /** USDC some other payer sends to the wallet in the same block as a withdraw. */
  inflow: bigint;
  /** Receipt waits that throw before one succeeds. */
  receiptFailures: number;
  /** A successful withdraw moves no USDC. */
  withdrawNoop: boolean;
  /** Pending nonce of the account: advanced by every broadcast tx. */
  nonce: number;
  nonceReads: number;
};

function fake(chain: Chain, calls: string[]): BaseWallet {
  let n = 0;
  const status = new Map<string, "success" | "reverted">();
  const logsOf = new Map<string, Log[]>();
  const receiptOf = (hash: `0x${string}`) => ({ ...GAS, transactionHash: hash, status: status.get(hash), logs: logsOf.get(hash) ?? [] });
  const publicClient = {
    getGasPrice: async () => chain.gasPrice,
    getBalance: async () => 10n ** 16n,
    readContract: async (a: { address: string; functionName: string; args?: readonly unknown[] }) => {
      if (a.functionName === "getReserveData") return { configuration: { data: chain.config }, currentLiquidityRate: 29n * 10n ** 24n, aTokenAddress: A_BAS_USDC };
      if (a.functionName === "balanceOf" && a.address === A_BAS_USDC) return chain.aToken;
      if (a.functionName === "balanceOf" && a.address === BASE_USDC) return chain.usdc;
      throw new Error(`unexpected read ${a.functionName}`);
    },
    waitForTransactionReceipt: async ({ hash }: { hash: `0x${string}` }) => {
      if (chain.receiptFailures > 0) {
        chain.receiptFailures--;
        throw new Error("Timed out while waiting for transaction");
      }
      return receiptOf(hash);
    },
    getTransactionCount: async (a: { address: string; blockTag?: string }) => {
      expect(a).toEqual({ address: ME, blockTag: "pending" });
      chain.nonceReads++;
      return chain.nonce;
    },
    simulateContract: async () => {
      throw new Error("unused");
    },
  };
  const walletClient = {
    writeContract: async (a: { address: string; functionName: string; args: readonly unknown[]; maxFeePerGas?: bigint; gas?: bigint; nonce?: number }) => {
      fees.push(a.maxFeePerGas);
      let label: string;
      if (a.functionName === "approve") label = `approve:${a.args[0] === AAVE_POOL ? "pool" : a.args[0]}:${a.args[1]}`;
      else label = `${a.functionName}:${a.args[1] === maxUint256 ? "max" : a.args[1]}`;
      calls.push(label);
      txs.push({ label, gas: a.gas, nonce: a.nonce });
      if (chain.throwOn.has(a.functionName + (a.functionName === "approve" ? `:${a.args[1]}` : ""))) throw new Error(`${label} failed`);
      chain.nonce++;
      const hash = `0x${(++n).toString(16).padStart(64, "0")}` as `0x${string}`;
      const reverted = chain.revert.has(a.functionName);
      status.set(hash, reverted ? "reverted" : "success");
      if (!reverted && a.functionName === "supply") {
        const amt = a.args[1] as bigint;
        chain.usdc -= amt;
        chain.aToken += amt;
      }
      if (!reverted && a.functionName === "withdraw" && !chain.withdrawNoop) {
        const req = a.args[1] as bigint;
        const w = req === maxUint256 ? chain.aToken : req;
        chain.aToken -= w;
        chain.usdc += w + chain.inflow;
        if (chain.emitLogs) logsOf.set(hash, [transferLog(A_BAS_USDC, ME, w)]);
      }
      return hash;
    },
  };
  return { address: ME, publicClient, walletClient } as unknown as BaseWallet;
}

function transferLog(from: `0x${string}`, to: `0x${string}`, value: bigint): Log {
  return {
    address: BASE_USDC,
    topics: encodeEventTopics({ abi: erc20Abi, eventName: "Transfer", args: { from, to } }),
    data: encodeAbiParameters([{ type: "uint256" }], [value]),
  } as unknown as Log;
}

let db: Db;
let chain: Chain;
let calls: string[];
let logs: string[];
let fees: (bigint | undefined)[];
let txs: { label: string; gas?: bigint; nonce?: number }[];
const rows = (kind: string) => listEntries(db, "mainnet", 100, 0).filter((r) => r.kind === kind).reverse();
const make = () =>
  createAaveExecutor({ db, env: "mainnet", wallet: fake(chain, calls), limits: { maxBaseGasGwei: 0.05 }, ethUsd: async () => ETH_USD, log: (l) => logs.push(l) });

beforeEach(() => {
  db = openDb(":memory:");
  chain = { usdc: 50_000_000n, aToken: 0n, config: 1n << 56n, gasPrice: 6_000_000n, revert: new Set(), throwOn: new Set(), emitLogs: false, inflow: 0n, receiptFailures: 0, withdrawNoop: false, nonce: 40, nonceReads: 0 };
  calls = [];
  logs = [];
  fees = [];
  txs = [];
});

describe("aave supply", () => {
  it("approves exactly the amount, supplies, books a transfer", async () => {
    const ex = make();
    await ex.supply(10, 7);
    expect(calls).toEqual(["approve:pool:10000000", "supply:10000000"]);
    expect(rows("transfer")[0]).toMatchObject({ amount: "-10.000000", usdValue: -10, decisionId: 7, counterparty: AAVE_POOL, chain: "base", asset: "USDC" });
    expect(rows("transfer")[0]?.note).toMatch(/Aave v3 supply/);
    expect(aavePrincipalUsd(db, "mainnet")).toBeCloseTo(10, 9);
  });

  it("resets the allowance to 0 when supply reverts", async () => {
    chain.revert.add("supply");
    await expect(make().supply(10)).rejects.toThrow(/revert/);
    expect(calls).toEqual(["approve:pool:10000000", "supply:10000000", "approve:pool:0"]);
    expect(rows("transfer")).toHaveLength(0);
  });

  it("resets the allowance when supply throws before sending, ALERT when the reset fails", async () => {
    chain.throwOn.add("supply");
    chain.throwOn.add("approve:0");
    await expect(make().supply(10)).rejects.toThrow(/supply/);
    expect(calls).toEqual(["approve:pool:10000000", "supply:10000000", "approve:pool:0"]);
    expect(logs.some((l) => l.startsWith("ALERT"))).toBe(true);
  });

  it("refuses a paused or frozen reserve", async () => {
    chain.config = (1n << 56n) | (1n << 60n);
    await expect(make().supply(10)).rejects.toThrow(/paused/);
    chain.config = (1n << 56n) | (1n << 57n);
    await expect(make().supply(10)).rejects.toThrow(/frozen/);
    chain.config = 0n;
    await expect(make().supply(10)).rejects.toThrow(/not active/);
    expect(calls).toEqual([]);
  });

  it("refuses gas price above 0.05 gwei", async () => {
    chain.gasPrice = 60_000_000n;
    await expect(make().supply(10)).rejects.toThrow(/gas price/);
    await expect(make().withdraw(1)).rejects.toThrow(/gas price/);
    expect(calls).toEqual([]);
  });

  it("refuses an amount that rounds to 0 and more than the wallet holds", async () => {
    await expect(make().supply(0.0000001)).rejects.toThrow(/rounds to 0/);
    await expect(make().withdraw(0)).rejects.toThrow(/rounds to 0/);
    await expect(make().supply(51)).rejects.toThrow(/USDC/);
    expect(calls).toEqual([]);
  });
});

describe("aave nonces and gas", () => {
  it("sends consecutive txs with local nonces n, n+1, ... and reads the pending nonce once", async () => {
    const ex = make();
    await ex.supply(10);
    await ex.withdraw("all");
    expect(txs.map((t) => t.nonce)).toEqual([40, 41, 42]);
    expect(chain.nonceReads).toBe(1);
  });

  it("gives every write an explicit gas limit", async () => {
    const ex = make();
    await ex.supply(10);
    await ex.withdraw(1);
    expect(txs.map((t) => [t.label, t.gas])).toEqual([
      ["approve:pool:10000000", BigInt(AAVE_GAS_LIMIT.approve)],
      ["supply:10000000", BigInt(AAVE_GAS_LIMIT.supply)],
      ["withdraw:1000000", BigInt(AAVE_GAS_LIMIT.withdraw)],
    ]);
  });

  it("re-reads the pending nonce after a failed send; the revoke uses it and an explicit gas limit", async () => {
    chain.throwOn.add("supply");
    await expect(make().supply(10)).rejects.toThrow(/supply/);
    expect(txs).toEqual([
      { label: "approve:pool:10000000", gas: BigInt(AAVE_GAS_LIMIT.approve), nonce: 40 },
      { label: "supply:10000000", gas: BigInt(AAVE_GAS_LIMIT.supply), nonce: 41 },
      { label: "approve:pool:0", gas: BigInt(AAVE_GAS_LIMIT.approve), nonce: 41 },
    ]);
    expect(chain.nonceReads).toBe(2);
  });

  it("keeps the nonce of a sent tx whose receipt reverted", async () => {
    chain.revert.add("supply");
    await expect(make().supply(10)).rejects.toThrow(/revert/);
    expect(txs.map((t) => t.nonce)).toEqual([40, 41, 42]);
    expect(chain.nonceReads).toBe(1);
  });

  it("sets gas limits at measured gas +30% and cost estimates at +20%", () => {
    expect(AAVE_GAS_LIMIT).toEqual({ approve: 72_000, supply: 300_000, withdraw: 300_000 });
    expect(AAVE_GAS).toEqual({ approve: 66_500, supply: 250_000, withdraw: 250_000 });
  });
});

describe("aave withdraw", () => {
  it("withdraw books principal share and interest", async () => {
    const ex = make();
    await ex.supply(10);
    chain.aToken = 10_200_000n;
    calls.length = 0;
    await ex.withdraw(5.1, { decisionId: 9 });
    expect(calls).toEqual(["withdraw:5100000"]);
    expect(rows("transfer")[1]).toMatchObject({ amount: "5.000000", usdValue: 5, decisionId: 9, counterparty: AAVE_POOL });
    expect(rows("yield")[0]).toMatchObject({ amount: "0.100000", usdValue: 0.1, decisionId: 9, counterparty: AAVE_POOL });
    expect(aavePrincipalUsd(db, "mainnet")).toBeCloseTo(5, 9);
    expect(aaveYieldUsd(db, "mainnet")).toBeCloseTo(0.1, 9);
  });

  it("full withdraw uses maxUint256 and zeroes principal", async () => {
    const ex = make();
    await ex.supply(10);
    chain.aToken = 10_050_000n;
    calls.length = 0;
    await ex.withdraw("all", { auto: true });
    expect(calls).toEqual(["withdraw:max"]);
    expect(aavePrincipalUsd(db, "mainnet")).toBeCloseTo(0, 9);
    expect(aaveYieldUsd(db, "mainnet")).toBeCloseTo(0.05, 9);
    expect(rows("yield")[0]?.note).toMatch(/auto-withdraw/);
    expect(rows("transfer")[1]?.note).toMatch(/auto-withdraw/);
  });

  it("an amount at or above the aToken balance withdraws everything", async () => {
    const ex = make();
    await ex.supply(10);
    calls.length = 0;
    await ex.withdraw(12);
    expect(calls).toEqual(["withdraw:max"]);
    expect(aavePrincipalUsd(db, "mainnet")).toBeCloseTo(0, 9);
    expect(rows("yield")).toHaveLength(0);
  });

  it("repeated partial withdraws never book negative interest", async () => {
    const ex = make();
    await ex.supply(10);
    chain.aToken = 10_000_003n;
    for (const usd of [3.333333, 3.333333, 1, 0.000001]) {
      await ex.withdraw(usd);
      chain.aToken += 1n;
    }
    await ex.withdraw("all");
    for (const r of rows("yield")) expect(r.usdValue).toBeGreaterThan(0);
    for (const r of rows("transfer").slice(1)) expect(r.usdValue).toBeGreaterThan(0);
    expect(aavePrincipalUsd(db, "mainnet")).toBeCloseTo(0, 9);
    expect(aaveYieldUsd(db, "mainnet")).toBeCloseTo(0.000007, 9);
  });

  it("counts the USDC Transfer log, not a concurrent inflow", async () => {
    const ex = make();
    await ex.supply(10);
    chain.aToken = 10_200_000n;
    chain.emitLogs = true;
    chain.inflow = 2_000_000n;
    await ex.withdraw(5.1);
    expect(rows("transfer")[1]).toMatchObject({ amount: "5.000000" });
    expect(rows("yield")[0]).toMatchObject({ amount: "0.100000" });
  });

  it("books the whole withdrawal as transfer when no principal is booked", async () => {
    chain.aToken = 3_000_000n;
    await make().withdraw("all");
    expect(rows("transfer")[0]).toMatchObject({ amount: "3.000000", usdValue: 3 });
    expect(rows("yield")).toHaveLength(0);
  });

  it("a withdraw with unknown principal leaves the booked principal at 0", async () => {
    chain.aToken = 10_000_000n;
    const ex = make();
    await ex.withdraw(4);
    expect(rows("transfer")[0]).toMatchObject({ amount: "4.000000", note: expect.stringMatching(/unknown principal/) });
    expect(aavePrincipalUsd(db, "mainnet")).toBeCloseTo(0, 9);
    expect(aaveYieldUsd(db, "mainnet")).toBe(0);
    await ex.supply(2);
    expect(aavePrincipalUsd(db, "mainnet")).toBe(2);
  });

  it("a reverted withdraw throws and books no transfer or yield", async () => {
    const ex = make();
    await ex.supply(10);
    chain.revert.add("withdraw");
    await expect(ex.withdraw(5)).rejects.toThrow(/revert/);
    expect(rows("transfer")).toHaveLength(1);
    expect(rows("yield")).toHaveLength(0);
    expect(rows("trading_fee")).toHaveLength(3);
  });

  it("refuses when nothing is supplied", async () => {
    await expect(make().withdraw(1)).rejects.toThrow(/nothing/);
    expect(calls).toEqual([]);
  });
});

describe("fix round 1", () => {
  it("waits again on the same hash when a receipt wait throws", async () => {
    const ex = make();
    await ex.supply(10);
    calls.length = 0;
    chain.receiptFailures = 2;
    await ex.withdraw("all");
    expect(calls).toEqual(["withdraw:max"]);
    expect(rows("transfer")[1]).toMatchObject({ amount: "10.000000" });
    expect(logs.some((l) => l.startsWith("ALERT"))).toBe(false);
  });

  it("ALERTs with the hash and rethrows when every wait fails", async () => {
    const ex = make();
    await ex.supply(10);
    calls.length = 0;
    chain.receiptFailures = 3;
    await expect(ex.withdraw("all")).rejects.toThrow(/Timed out/);
    expect(calls).toEqual(["withdraw:max"]);
    expect(logs.find((l) => l.startsWith("ALERT"))).toMatch(/0x0+3/);
    expect(rows("transfer")).toHaveLength(1);
  });

  it("waitForBaseReceipt returns the receipt after a failure", async () => {
    let n = 0;
    const pc = {
      waitForTransactionReceipt: async () => {
        if (n++ === 0) throw new Error("timeout");
        return { status: "success" };
      },
    } as never;
    const seen: string[] = [];
    await expect(waitForBaseReceipt(pc, "0xab", (l) => seen.push(l))).resolves.toMatchObject({ status: "success" });
    expect(n).toBe(2);
    expect(seen).toEqual([]);
  });

  it("caps booked principal at the aToken balance", async () => {
    const ex = make();
    await ex.supply(10);
    chain.aToken = 8_000_000n;
    await ex.withdraw("all");
    expect(rows("transfer")[1]).toMatchObject({ amount: "8.000000", usdValue: 8 });
    expect(rows("yield")).toHaveLength(0);
  });

  it("throws and books nothing when the withdraw delivers no USDC", async () => {
    const ex = make();
    await ex.supply(10);
    chain.withdrawNoop = true;
    await expect(ex.withdraw(5)).rejects.toThrow(/delivered/);
    expect(rows("transfer")).toHaveLength(1);
    expect(rows("yield")).toHaveLength(0);
  });
});

describe("fix round 1: allowance and fee cap", () => {
  it("resets the allowance when the approve receipt never arrives", async () => {
    chain.receiptFailures = 3;
    await expect(make().supply(10)).rejects.toThrow(/Timed out/);
    expect(calls).toEqual(["approve:pool:10000000", "approve:pool:0"]);
  });

  it("sends no reset when the approve is never broadcast", async () => {
    chain.throwOn.add("approve:10000000");
    await expect(make().supply(10)).rejects.toThrow(/approve/);
    expect(calls).toEqual(["approve:pool:10000000"]);
  });

  it("caps maxFeePerGas at maxBaseGasGwei", async () => {
    await make().supply(10);
    expect(fees).toEqual([50_000_000n, 50_000_000n]);
  });
});

describe("Base gas", () => {
  it("books Base gas as trading_fee ETH", async () => {
    await make().supply(10);
    const fees = rows("trading_fee");
    expect(fees).toHaveLength(2);
    // 100_000 * 6_000_000 + 400_000_000_000 = 1_000_000_000_000 wei
    expect(fees[0]).toMatchObject({ chain: "base", asset: "ETH", amount: "-0.000001", note: "Aave gas" });
    expect(fees[0]?.usdValue).toBeCloseTo(-0.002, 9);
    expect(fees[0]?.txId).toMatch(/^0x/);
    expect(fees[0]?.explorerUrl).toMatch(/basescan\.org\/tx\//);
  });

  it("bookBaseGas treats a missing l1Fee as 0", () => {
    bookBaseGas(db, "mainnet", { gasUsed: 100_000n, effectiveGasPrice: 6_000_000n, transactionHash: "0xab" }, ETH_USD, "swap gas", 3);
    expect(rows("trading_fee")[0]).toMatchObject({ amount: "-0.0000006", decisionId: 3, note: "swap gas" });
  });
});

// baseAccount(cfg) must satisfy BaseWallet.
const _wallet: BaseWallet = null as unknown as ReturnType<typeof baseAccount>;
void _wallet;
