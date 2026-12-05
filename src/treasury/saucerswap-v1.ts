import { decodeFunctionResult, encodeFunctionData, parseAbi } from "viem";
import type { Env } from "../config.js";
import { longZero, MIRROR_BASE, mirrorCall, mirrorGet, type MirrorDeps } from "./mirror.js";
import { minOut } from "./saucerswap.js";

/** SaucerSwap V1 USDC-HBAR pair per network. Testnet token0 is WHBAR, mainnet token0 is USDC. */
export const SAUCER_V1: Record<Env, { router: string; usdc: string; whbar: string; pair: string; pairEvm: `0x${string}`; lpToken: string }> = {
  mainnet: {
    router: "0.0.3045981",
    usdc: "0.0.456858",
    whbar: "0.0.1456986",
    pair: "0.0.1462797",
    pairEvm: "0xdb34c1ef944883f0e5a2fc18b6c1978b088bd31d",
    lpToken: "0.0.1462798",
  },
  testnet: {
    router: "0.0.19264",
    usdc: "0.0.429274",
    whbar: "0.0.15058",
    pair: "0.0.11735415",
    pairEvm: "0xf25a66c45c9bc839127ef51fb157180afccde45f",
    lpToken: "0.0.11735416",
  },
};

export const LP_ADD_GAS = 240_000;
/** Hedera fee schedule price of a TokenAssociateTransaction, paid in HBAR at the network rate. */
export const LP_ASSOCIATE_FEE_USD = 0.05;
export const LP_REMOVE_GAS_LIMIT = 3_100_000;

export const ROUTER_V1_ABI = parseAbi([
  "function addLiquidityETH(address token, uint256 amountTokenDesired, uint256 amountTokenMin, uint256 amountETHMin, address to, uint256 deadline) payable returns (uint256 amountToken, uint256 amountETH, uint256 liquidity)",
  "function removeLiquidityETH(address token, uint256 liquidity, uint256 amountTokenMin, uint256 amountETHMin, address to, uint256 deadline) returns (uint256 amountToken, uint256 amountETH)",
]);

const PAIR_ABI = parseAbi([
  "function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)",
  "function token0() view returns (address)",
  "function lpToken() view returns (address)",
]);

/** Reserves in atomic units: micro-USDC and tinybars (WHBAR has 8 decimals). */
export type PairState = { usdcAtomic: bigint; tinybar: bigint; lpSupply: bigint };

const withBase = (env: Env, deps: MirrorDeps): MirrorDeps => ({ ...deps, mirrorBase: deps.mirrorBase ?? MIRROR_BASE[env] });

export async function readPair(env: Env, deps: MirrorDeps = {}): Promise<PairState> {
  const d = withBase(env, deps);
  const c = SAUCER_V1[env];
  const to = longZero(c.pair);
  const call = (functionName: "getReserves" | "token0" | "lpToken") => mirrorCall({ to, data: encodeFunctionData({ abi: PAIR_ABI, functionName }) }, d);
  const [res, t0Raw, lpRaw, token] = await Promise.all([call("getReserves"), call("token0"), call("lpToken"), mirrorGet(`/api/v1/tokens/${c.lpToken}`, d)]);
  const [r0, r1] = decodeFunctionResult({ abi: PAIR_ABI, functionName: "getReserves", data: res });
  const t0 = decodeFunctionResult({ abi: PAIR_ABI, functionName: "token0", data: t0Raw }).toLowerCase();
  const lp = decodeFunctionResult({ abi: PAIR_ABI, functionName: "lpToken", data: lpRaw }).toLowerCase();
  if (lp !== longZero(c.lpToken)) throw new Error(`unexpected pair lpToken ${lp}`);
  if (token?.total_supply == null) throw new Error(`no total supply for LP token ${c.lpToken}`);
  const lpSupply = BigInt(token.total_supply);
  if (t0 === longZero(c.usdc)) return { usdcAtomic: BigInt(r0), tinybar: BigInt(r1), lpSupply };
  if (t0 === longZero(c.whbar)) return { usdcAtomic: BigInt(r1), tinybar: BigInt(r0), lpSupply };
  throw new Error(`unexpected pair token0 ${t0}`);
}

export type LpPosition = { lpAtomic: bigint; usdcAtomic: bigint; tinybar: bigint; associated: boolean };

/** The account's LP tokens and their pro-rata share of the reserves; `associated` is false when the account never associated the LP token. */
export async function readLpPosition(env: Env, account: string, deps: MirrorDeps = {}): Promise<LpPosition> {
  const d = withBase(env, deps);
  const [pair, held] = await Promise.all([readPair(env, d), mirrorGet(`/api/v1/accounts/${account}/tokens?token.id=${SAUCER_V1[env].lpToken}`, d)]);
  const entry = (held?.tokens ?? []).find((t: any) => t.token_id === SAUCER_V1[env].lpToken);
  if (!entry) return { lpAtomic: 0n, usdcAtomic: 0n, tinybar: 0n, associated: false };
  const lpAtomic = BigInt(entry.balance);
  if (pair.lpSupply <= 0n) return { lpAtomic, usdcAtomic: 0n, tinybar: 0n, associated: true };
  return { lpAtomic, usdcAtomic: (lpAtomic * pair.usdcAtomic) / pair.lpSupply, tinybar: (lpAtomic * pair.tinybar) / pair.lpSupply, associated: true };
}

/** Pair price in USD per HBAR, USDC counted at 1 USD. */
export function pairHbarUsd(p: PairState): number {
  return p.tinybar > 0n ? Number(p.usdcAtomic) / 1e6 / (Number(p.tinybar) / 1e8) : 0;
}

/** Tinybars that match `usdcAtomic` at the pair ratio, floored. */
export function hbarForUsdc(usdcAtomic: bigint, p: PairState): bigint {
  if (p.usdcAtomic <= 0n) throw new Error("empty pair");
  return (usdcAtomic * p.tinybar) / p.usdcAtomic;
}

/** Payable: the caller sends `tinybar` as the transaction value. */
export function addLiquidityCalldata(env: Env, p: { usdcAtomic: bigint; tinybar: bigint; slippage: number; to: `0x${string}`; deadline: bigint }): `0x${string}` {
  return encodeFunctionData({
    abi: ROUTER_V1_ABI,
    functionName: "addLiquidityETH",
    args: [longZero(SAUCER_V1[env].usdc), p.usdcAtomic, minOut(p.usdcAtomic, p.slippage), minOut(p.tinybar, p.slippage), p.to, p.deadline],
  });
}

export function removeLiquidityCalldata(env: Env, p: { lpAtomic: bigint; minUsdc: bigint; minTinybar: bigint; to: `0x${string}`; deadline: bigint }): `0x${string}` {
  if (p.minUsdc <= 0n || p.minTinybar <= 0n) throw new Error("remove minimums must be positive");
  return encodeFunctionData({
    abi: ROUTER_V1_ABI,
    functionName: "removeLiquidityETH",
    args: [longZero(SAUCER_V1[env].usdc), p.lpAtomic, p.minUsdc, p.minTinybar, p.to, p.deadline],
  });
}
