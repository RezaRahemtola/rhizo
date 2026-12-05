import { decodeFunctionData, encodeAbiParameters, encodeEventTopics, parseAbi, type Log } from "viem";
import { beforeEach, describe, expect, it } from "vitest";
import { BASE_USDC } from "../../src/base/balance.js";
import { createEthSwapExecutor, ETH_SWAP_GAS, ETH_SWAP_GAS_LIMIT, ethSwapCalldata, quoteUsdcToEth, UNI, ROUTER_ABI } from "../../src/base/eth-swap.js";
import type { BaseWallet } from "../../src/base/aave-exec.js";
import { openDb, type Db } from "../../src/db/index.js";
import { listEntries } from "../../src/db/ledger.js";

const ME = "0x1111111111111111111111111111111111111111" as const;
const ETH_USD = 2000;
/** Swap tx fee: 100k × 0.006 gwei + 0.0000004 ETH L1 = 1e12 wei. */
const GAS = { gasUsed: 100_000n, effectiveGasPrice: 6_000_000n, l1Fee: 400_000_000_000n };
const GAS_WEI = 1_000_000_000_000n;
const WETH_ABI = parseAbi(["event Withdrawal(address indexed src, uint256 wad)"]);

type Chain = {
  usdc: bigint;
  eth: bigint;
  gasPrice: bigint;
  /** QuoterV2 amountOut for the requested input, in wei. */
  quote: (amountIn: bigint) => bigint;
  /** Wei the swap actually delivers. */
  out: bigint;
  revert: Set<string>;
  emitLogs: boolean;
  /** Receipt waits that throw before one succeeds. */
  receiptFailures?: number;
  /** Function names whose send throws before broadcast. */
  throwOn?: Set<string>;
  /** Pending nonce of the account: advanced by every broadcast tx. */
  nonce: number;
  nonceReads: number;
};

function fake(chain: Chain, calls: string[], sent: { data?: readonly unknown[] }): BaseWallet {
  let n = 0;
  const status = new Map<string, "success" | "reverted">();
  const logsOf = new Map<string, Log[]>();
  const publicClient = {
    getGasPrice: async () => chain.gasPrice,
    getBalance: async () => chain.eth,
    getTransactionCount: async (a: { address: string; blockTag?: string }) => {
      expect(a).toEqual({ address: ME, blockTag: "pending" });
      chain.nonceReads++;
      return chain.nonce;
    },
    readContract: async (a: { address: string; functionName: string }) => {
      if (a.functionName === "balanceOf" && a.address === BASE_USDC) return chain.usdc;
      throw new Error(`unexpected read ${a.functionName}`);
    },
    simulateContract: async (a: { address: string; functionName: string; args: readonly [{ amountIn: bigint; fee: number }] }) => {
      if (a.address !== UNI.quoter || a.functionName !== "quoteExactInputSingle") throw new Error("unexpected simulate");
      return { result: [chain.quote(a.args[0].amountIn), 0n, 1, 80_000n] };
    },
    waitForTransactionReceipt: async ({ hash }: { hash: `0x${string}` }) => {
      if (chain.receiptFailures) {
        chain.receiptFailures--;
        throw new Error("Timed out while waiting for transaction");
      }
      return { ...GAS, transactionHash: hash, status: status.get(hash), logs: logsOf.get(hash) ?? [] };
    },
  };
  const walletClient = {
    writeContract: async (a: { address: string; functionName: string; args: readonly unknown[]; maxFeePerGas?: bigint; gas?: bigint; nonce?: number }) => {
      fees.push(a.maxFeePerGas);
      const label = a.functionName === "approve" ? `approve:${a.args[0] === UNI.router ? "router" : a.args[0]}:${a.args[1]}` : a.functionName;
      calls.push(label);
      txs.push({ label, gas: a.gas, nonce: a.nonce });
      if (chain.throwOn?.has(a.functionName)) throw new Error(`${label} failed`);
      chain.nonce++;
      const hash = `0x${(++n).toString(16).padStart(64, "0")}` as `0x${string}`;
      const reverted = chain.revert.has(a.functionName);
      status.set(hash, reverted ? "reverted" : "success");
      chain.eth -= GAS_WEI;
      if (a.functionName === "multicall") {
        sent.data = a.args;
        if (!reverted) {
          const [, [swap]] = a.args as [bigint, `0x${string}`[]];
          const { args } = decodeFunctionData({ abi: ROUTER_ABI, data: swap! }) as unknown as { args: [{ amountIn: bigint }] };
          chain.usdc -= args[0].amountIn;
          chain.eth += chain.out;
          if (chain.emitLogs) logsOf.set(hash, [withdrawalLog(UNI.router, chain.out)]);
        }
      }
      return hash;
    },
  };
  return { address: ME, publicClient, walletClient } as unknown as BaseWallet;
}

function withdrawalLog(src: `0x${string}`, wad: bigint): Log {
  return {
    address: UNI.weth,
    topics: encodeEventTopics({ abi: WETH_ABI, eventName: "Withdrawal", args: { src } }),
    data: encodeAbiParameters([{ type: "uint256" }], [wad]),
  } as unknown as Log;
}

/** Wei for `usdcAtomic` at `price` USD/ETH. */
const weiAt = (usdcAtomic: bigint, price: number) => (usdcAtomic * 10n ** 12n * 10n ** 6n) / BigInt(Math.round(price * 1e6));

let db: Db;
let chain: Chain;
let calls: string[];
let sent: { data?: readonly unknown[] };
let logs: string[];
let fees: (bigint | undefined)[];
let txs: { label: string; gas?: bigint; nonce?: number }[];
const rows = (kind: string) => listEntries(db, "mainnet", 100, 0).filter((r) => r.kind === kind).reverse();
const make = () =>
  createEthSwapExecutor({
    db,
    env: "mainnet",
    wallet: fake(chain, calls, sent),
    limits: { maxBaseGasGwei: 0.05, maxPriceDeviation: 0.02, slippage: 0.01 },
    ethUsd: async () => ETH_USD,
    log: (l) => logs.push(l),
  });

beforeEach(() => {
  db = openDb(":memory:");
  // $0.50 at 2005 USD/ETH: 0.25% worse than Chainlink, i.e. the pool fee plus price impact.
  chain = {
    usdc: 5_000_000n,
    eth: 10n ** 15n,
    gasPrice: 6_000_000n,
    quote: (a) => weiAt(a, 2005),
    out: weiAt(500_000n, 2005),
    revert: new Set(),
    emitLogs: true,
    nonce: 7,
    nonceReads: 0,
  };
  calls = [];
  txs = [];
  sent = {};
  logs = [];
  fees = [];
});

describe("ethSwapCalldata", () => {
  it("is a router multicall: exactInputSingle to ADDRESS_THIS at fee 500, then unwrapWETH9 to the wallet", () => {
    const data = ethSwapCalldata({ usdcAtomic: 500_000n, minWei: 123n, recipient: ME, deadline: 1_900_000_000n });
    const outer = decodeFunctionData({ abi: ROUTER_ABI, data });
    expect(outer.functionName).toBe("multicall");
    const [deadline, inner] = outer.args as [bigint, `0x${string}`[]];
    expect(deadline).toBe(1_900_000_000n);
    expect(inner).toHaveLength(2);
    const swap = decodeFunctionData({ abi: ROUTER_ABI, data: inner[0]! });
    expect(swap.functionName).toBe("exactInputSingle");
    expect(swap.args![0]).toEqual({
      tokenIn: BASE_USDC,
      tokenOut: UNI.weth,
      fee: 500,
      recipient: "0x0000000000000000000000000000000000000002",
      amountIn: 500_000n,
      amountOutMinimum: 123n,
      sqrtPriceLimitX96: 0n,
    });
    const unwrap = decodeFunctionData({ abi: ROUTER_ABI, data: inner[1]! });
    expect(unwrap.functionName).toBe("unwrapWETH9");
    expect(unwrap.args).toEqual([123n, ME]);
  });

  it("pins the verified Uniswap v3 Base addresses", () => {
    expect(UNI).toMatchObject({
      router: "0x2626664c2603336E57B271c5C0b26F421741e481",
      quoter: "0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a",
      weth: "0x4200000000000000000000000000000000000006",
      pool: "0xd0b53D9277642d899DF5C87A3966A349A798F224",
      fee: 500,
    });
  });
});

describe("quoteUsdcToEth", () => {
  it("returns QuoterV2 amountOut", async () => {
    const w = fake(chain, calls, sent);
    expect(await quoteUsdcToEth(w.publicClient, 1_000_000n)).toBe(weiAt(1_000_000n, 2005));
  });
});

describe("eth swap nonces and gas", () => {
  it("sends approve then swap with nonces n, n+1 and explicit gas limits, reading the nonce once", async () => {
    const ex = make();
    await ex.swap(0.5);
    await ex.swap(0.5);
    expect(txs).toEqual([
      { label: "approve:router:500000", gas: BigInt(ETH_SWAP_GAS_LIMIT.approve), nonce: 7 },
      { label: "multicall", gas: BigInt(ETH_SWAP_GAS_LIMIT.swap), nonce: 8 },
      { label: "approve:router:500000", gas: BigInt(ETH_SWAP_GAS_LIMIT.approve), nonce: 9 },
      { label: "multicall", gas: BigInt(ETH_SWAP_GAS_LIMIT.swap), nonce: 10 },
    ]);
    expect(chain.nonceReads).toBe(1);
  });

  it("re-reads the pending nonce after a failed send; the revoke uses it and an explicit gas limit", async () => {
    chain.throwOn = new Set(["multicall"]);
    await expect(make().swap(0.5)).rejects.toThrow(/multicall failed/);
    expect(txs).toEqual([
      { label: "approve:router:500000", gas: BigInt(ETH_SWAP_GAS_LIMIT.approve), nonce: 7 },
      { label: "multicall", gas: BigInt(ETH_SWAP_GAS_LIMIT.swap), nonce: 8 },
      { label: "approve:router:0", gas: BigInt(ETH_SWAP_GAS_LIMIT.approve), nonce: 8 },
    ]);
    expect(chain.nonceReads).toBe(2);
  });

  it("sets gas limits at measured gas +30% and cost estimates at +20%", () => {
    expect(ETH_SWAP_GAS_LIMIT).toEqual({ approve: 72_000, swap: 180_000 });
    expect(ETH_SWAP_GAS).toEqual({ approve: 66_500, swap: 166_000 });
  });
});

describe("eth swap executor", () => {
  it("approves exactly the amount to the router, swaps, books a swap row worth -fees and the gas", async () => {
    const res = await make().swap(0.5, { decisionId: 3 });
    expect(calls).toEqual(["approve:router:500000", "multicall"]);
    const [deadline, inner] = sent.data as [bigint, `0x${string}`[]];
    expect(Number(deadline)).toBeGreaterThan(Date.now() / 1000);
    const swapArgs = decodeFunctionData({ abi: ROUTER_ABI, data: inner[0]! }).args![0] as { amountOutMinimum: bigint };
    expect(swapArgs.amountOutMinimum).toBe((weiAt(500_000n, 2005) * 9900n) / 10_000n);
    const [row] = rows("swap");
    expect(row).toMatchObject({ chain: "base", asset: "ETH", decisionId: 3, counterparty: UNI.router });
    expect(Number(row!.amount)).toBeCloseTo(Number(chain.out) / 1e18, 15);
    expect(row!.usdValue).toBeLessThan(0);
    expect(row!.usdValue).toBeCloseTo((Number(chain.out) / 1e18) * ETH_USD - 0.5, 6);
    expect(row!.note).toMatch(/^Uniswap v3 USDC->ETH/);
    const gas = rows("trading_fee");
    expect(gas).toHaveLength(2);
    expect(gas.every((g) => g.note === "swap gas" && g.chain === "base" && g.asset === "ETH")).toBe(true);
    expect(res).toMatch(/0x0+2$/);
  });

  it("measures ETH out from the balance delta plus the swap's gas when the receipt has no WETH Withdrawal", async () => {
    chain.emitLogs = false;
    await make().swap(0.5);
    expect(rows("swap")[0]!.amount).toBe("0.000249376558603491");
  });

  it("throws and books no swap when the balance delta shows no ETH received", async () => {
    chain.emitLogs = false;
    chain.out = 0n;
    await expect(make().swap(0.5)).rejects.toThrow(/delivered 0 ETH/);
    expect(rows("swap")).toHaveLength(0);
  });

  it("waits again on the same hash when a receipt wait throws", async () => {
    chain.receiptFailures = 1;
    await make().swap(0.5);
    expect(calls).toEqual(["approve:router:500000", "multicall"]);
    expect(rows("swap")).toHaveLength(1);
    expect(logs.some((l) => l.startsWith("ALERT"))).toBe(false);
  });

  it("resets the allowance when the approve receipt never arrives", async () => {
    chain.receiptFailures = 3;
    await expect(make().swap(0.5)).rejects.toThrow(/Timed out/);
    expect(calls).toEqual(["approve:router:500000", "approve:router:0"]);
    expect(rows("swap")).toHaveLength(0);
  });

  it("books the swap and its gas when the swap receipt arrives on a retry", async () => {
    let waits = 0;
    const w = fake(chain, calls, sent);
    const inner = w.publicClient.waitForTransactionReceipt;
    (w.publicClient as { waitForTransactionReceipt: typeof inner }).waitForTransactionReceipt = (async (a: { hash: `0x${string}` }) => {
      if (++waits === 2) throw new Error("Timed out while waiting for transaction");
      return inner(a);
    }) as typeof inner;
    await createEthSwapExecutor({ db, env: "mainnet", wallet: w, limits: { maxBaseGasGwei: 0.05, maxPriceDeviation: 0.02, slippage: 0.01 }, ethUsd: async () => ETH_USD, log: (l) => logs.push(l) }).swap(0.5);
    expect(calls).toEqual(["approve:router:500000", "multicall"]);
    expect(rows("swap")).toHaveLength(1);
    expect(rows("trading_fee")).toHaveLength(2);
  });

  it("caps maxFeePerGas at maxBaseGasGwei", async () => {
    await make().swap(0.5);
    expect(fees).toEqual([50_000_000n, 50_000_000n]);
  });

  it("notes an auto top-up", async () => {
    await make().swap(1, { auto: true });
    expect(rows("swap")[0]!.note).toMatch(/^auto top-up/);
  });

  it("throws when the quote deviates from Chainlink by more than 2%", async () => {
    chain.quote = (a) => weiAt(a, 2100);
    await expect(make().swap(0.5)).rejects.toThrow(/deviates/);
    expect(calls).toEqual([]);
  });

  it("resets the allowance to 0 when the swap reverts and books no swap", async () => {
    chain.revert.add("multicall");
    await expect(make().swap(0.5)).rejects.toThrow(/revert/);
    expect(calls).toEqual(["approve:router:500000", "multicall", "approve:router:0"]);
    expect(rows("swap")).toHaveLength(0);
    expect(rows("trading_fee")).toHaveLength(3);
  });

  it("refuses gas price above 0.05 gwei, an amount rounding to 0, more USDC than held", async () => {
    chain.gasPrice = 60_000_000n;
    await expect(make().swap(0.5)).rejects.toThrow(/gas price/);
    chain.gasPrice = 6_000_000n;
    await expect(make().swap(0.0000001)).rejects.toThrow(/rounds to 0/);
    await expect(make().swap(6)).rejects.toThrow(/USDC/);
    expect(calls).toEqual([]);
  });
});
