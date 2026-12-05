import { encodeFunctionData, getAddress, maxUint256, parseAbi, type PublicClient } from "viem";
import { BASE_USDC } from "./balance.js";

export const AAVE_POOL = "0xA238Dd80C259a72e81d7e4664a9801593F98d1c5" as const;
export const A_BAS_USDC = "0x4e65fE4DbA92790696d040ac24Aa414708F5c0AB" as const;
export const ETH_USD_FEED_BASE = "0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70" as const;
export { BASE_USDC };

export const POOL_ABI = parseAbi([
  "function supply(address asset,uint256 amount,address onBehalfOf,uint16 referralCode)",
  "function withdraw(address asset,uint256 amount,address to) returns (uint256)",
  "function getReserveData(address asset) view returns (((uint256 data) configuration, uint128 liquidityIndex, uint128 currentLiquidityRate, uint128 variableBorrowIndex, uint128 currentVariableBorrowRate, uint128 currentStableBorrowRate, uint40 lastUpdateTimestamp, uint16 id, address aTokenAddress, address stableDebtTokenAddress, address variableDebtTokenAddress, address interestRateStrategyAddress, uint128 accruedToTreasury, uint128 unbacked, uint128 isolationModeTotalDebt))",
]);
const ERC20_ABI = parseAbi(["function balanceOf(address) view returns (uint256)"]);
const FEED_ABI = parseAbi(["function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)"]);

const FEED_DECIMALS = 8;
const FEED_MAX_AGE_SEC = 3600;
const RAY = 1e27;

export type ReserveFlags = { active: boolean; frozen: boolean; paused: boolean };

/** ReserveConfigurationMap bits: 56 active, 57 frozen, 60 paused. */
export function reserveFlags(configuration: bigint): ReserveFlags {
  const bit = (n: bigint) => ((configuration >> n) & 1n) === 1n;
  return { active: bit(56n), frozen: bit(57n), paused: bit(60n) };
}

export type AavePosition = { aTokenAtomic: bigint; apr: number; flags: ReserveFlags };
type Reader = Pick<PublicClient, "readContract">;

/** Throws when the reserve's aToken is not the pinned aBasUSDC. */
export async function readAavePosition(pc: Reader, owner: `0x${string}`): Promise<AavePosition> {
  const r = (await pc.readContract({ address: AAVE_POOL, abi: POOL_ABI, functionName: "getReserveData", args: [BASE_USDC] })) as {
    configuration: { data: bigint };
    currentLiquidityRate: bigint;
    aTokenAddress: string;
  };
  if (getAddress(r.aTokenAddress) !== getAddress(A_BAS_USDC)) throw new Error(`aave USDC aToken ${r.aTokenAddress} is not the pinned aBasUSDC`);
  const aTokenAtomic = (await pc.readContract({ address: A_BAS_USDC, abi: ERC20_ABI, functionName: "balanceOf", args: [owner] })) as bigint;
  return { aTokenAtomic, apr: Number(r.currentLiquidityRate) / RAY, flags: reserveFlags(r.configuration.data) };
}

/** Rejects a non-positive answer or one older than 3600 s. */
export async function readEthUsd(pc: Reader, now: number = Date.now()): Promise<number> {
  const [, answer, , updatedAt] = (await pc.readContract({ address: ETH_USD_FEED_BASE, abi: FEED_ABI, functionName: "latestRoundData" })) as readonly [
    bigint,
    bigint,
    bigint,
    bigint,
    bigint,
  ];
  const price = Number(answer) / 10 ** FEED_DECIMALS;
  const ts = Number(updatedAt);
  if (!(price > 0)) throw new Error("chainlink ETH/USD answer is not positive");
  if (now / 1000 - ts > FEED_MAX_AGE_SEC) throw new Error(`chainlink ETH/USD is stale (updated ${new Date(ts * 1000).toISOString()})`);
  return price;
}

/** Gas cost estimates per tx: measured gasUsed +20% (supply/withdraw not measured yet); L1 data fee is a flat per-tx estimate. */
export const AAVE_GAS = { approve: 66_500, supply: 250_000, withdraw: 250_000 } as const;
/** Gas limits sent with each tx (measured gasUsed +30%): no estimateGas runs, since a lagging RPC node would estimate on stale state. */
export const AAVE_GAS_LIMIT = { approve: 72_000, supply: 300_000, withdraw: 300_000 } as const;
export const BASE_L1_FEE_USD = 0.0001;

export function baseTxUsd(gas: number, gasPriceWei: bigint, ethUsd: number): number {
  return (gas * Number(gasPriceWei) * ethUsd) / 1e18 + BASE_L1_FEE_USD;
}

export function aaveRoundTripGasUsd(gasPriceWei: bigint, ethUsd: number): number {
  return [AAVE_GAS.approve, AAVE_GAS.supply, AAVE_GAS.withdraw].reduce((s, g) => s + baseTxUsd(g, gasPriceWei, ethUsd), 0);
}

/** Smallest deposit whose interest over `days` covers the round-trip gas; Infinity when apr <= 0. */
export function minProfitableDepositUsd(roundTripUsd: number, apr: number, days = 30): number {
  return apr > 0 ? (roundTripUsd * 365) / (apr * days) : Infinity;
}

export function supplyCalldata(amount: bigint, onBehalfOf: `0x${string}`): `0x${string}` {
  return encodeFunctionData({ abi: POOL_ABI, functionName: "supply", args: [BASE_USDC, amount, onBehalfOf, 0] });
}

export function withdrawCalldata(amount: bigint | "all", to: `0x${string}`): `0x${string}` {
  return encodeFunctionData({ abi: POOL_ABI, functionName: "withdraw", args: [BASE_USDC, amount === "all" ? maxUint256 : amount, to] });
}
