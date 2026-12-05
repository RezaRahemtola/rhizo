import { decodeFunctionData, maxUint256, parseAbi } from "viem";
import { describe, expect, it, vi } from "vitest";
import {
  A_BAS_USDC,
  AAVE_POOL,
  aaveRoundTripGasUsd,
  baseTxUsd,
  BASE_L1_FEE_USD,
  ETH_USD_FEED_BASE,
  minProfitableDepositUsd,
  readAavePosition,
  readEthUsd,
  reserveFlags,
  supplyCalldata,
  withdrawCalldata,
} from "../../src/base/aave.js";
import { BASE_USDC } from "../../src/base/balance.js";

const OWNER = "0x1111111111111111111111111111111111111111" as const;
const ABI = parseAbi([
  "function supply(address asset,uint256 amount,address onBehalfOf,uint16 referralCode)",
  "function withdraw(address asset,uint256 amount,address to) returns (uint256)",
]);

function reserve(over: { aToken?: string; rate?: bigint; config?: bigint } = {}) {
  return {
    configuration: { data: over.config ?? 1n << 56n },
    liquidityIndex: 0n,
    currentLiquidityRate: over.rate ?? 29n * 10n ** 24n,
    variableBorrowIndex: 0n,
    currentVariableBorrowRate: 0n,
    currentStableBorrowRate: 0n,
    lastUpdateTimestamp: 0,
    id: 0,
    aTokenAddress: over.aToken ?? A_BAS_USDC,
    stableDebtTokenAddress: OWNER,
    variableDebtTokenAddress: OWNER,
    interestRateStrategyAddress: OWNER,
    accruedToTreasury: 0n,
    unbacked: 0n,
    isolationModeTotalDebt: 0n,
  };
}

function pool(r: ReturnType<typeof reserve>, bal = 5_000_000n) {
  return {
    readContract: vi.fn(async (a: { functionName: string }) => (a.functionName === "getReserveData" ? r : bal)),
  } as never;
}

describe("reserveFlags", () => {
  it("reads active/frozen/paused bits", () => {
    expect(reserveFlags(1n << 56n)).toEqual({ active: true, frozen: false, paused: false });
    expect(reserveFlags(1n << 57n)).toEqual({ active: false, frozen: true, paused: false });
    expect(reserveFlags((1n << 56n) | (1n << 60n)).paused).toBe(true);
  });
});

describe("readAavePosition", () => {
  it("returns balance, apr and flags", async () => {
    const p = await readAavePosition(pool(reserve()), OWNER);
    expect(p.aTokenAtomic).toBe(5_000_000n);
    expect(p.apr).toBeCloseTo(0.029, 6);
    expect(p.flags.active).toBe(true);
  });
  it("rejects an unexpected aToken", async () => {
    await expect(readAavePosition(pool(reserve({ aToken: OWNER })), OWNER)).rejects.toThrow(/aToken/);
  });
});

describe("readEthUsd", () => {
  const feed = (answer: bigint, updatedAt: number) => ({ readContract: vi.fn(async () => [1n, answer, 0n, BigInt(updatedAt), 1n]) }) as never;
  it("reads a fresh price", async () => {
    expect(await readEthUsd(feed(130_660_000_000n, 1000), 1_000_500)).toBeCloseTo(1306.6, 6);
    expect(ETH_USD_FEED_BASE).toMatch(/^0x/);
  });
  it("rejects stale and non-positive", async () => {
    await expect(readEthUsd(feed(130_660_000_000n, 1000), 1_000_000 + 3_601_000)).rejects.toThrow(/stale/);
    await expect(readEthUsd(feed(0n, 1000), 1_000_000)).rejects.toThrow(/positive/);
  });
});

describe("gas break-even", () => {
  it("prices a tx", () => {
    expect(baseTxUsd(0, 0n, 1000)).toBe(BASE_L1_FEE_USD);
  });
  it("round trip", () => {
    expect(aaveRoundTripGasUsd(6_000_000n, 1306.6)).toBeCloseTo(0.00474, 5);
  });
  it("min profitable deposit", () => {
    expect(minProfitableDepositUsd(0.0134, 0.029)).toBeCloseTo(5.62, 2);
    expect(minProfitableDepositUsd(0.0134, 0)).toBe(Infinity);
  });
});

describe("calldata", () => {
  it("supply", () => {
    const d = decodeFunctionData({ abi: ABI, data: supplyCalldata(1_000_000n, OWNER) });
    expect(d.functionName).toBe("supply");
    expect(d.args).toEqual([BASE_USDC, 1_000_000n, OWNER, 0]);
  });
  it("withdraw all", () => {
    const d = decodeFunctionData({ abi: ABI, data: withdrawCalldata("all", OWNER) });
    expect(d.args).toEqual([BASE_USDC, maxUint256, OWNER]);
  });
  it("withdraw amount", () => {
    const d = decodeFunctionData({ abi: ABI, data: withdrawCalldata(7n, OWNER) });
    expect(d.args?.[1]).toBe(7n);
    expect(AAVE_POOL).toMatch(/^0x/);
  });
});
