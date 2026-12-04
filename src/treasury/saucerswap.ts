import { decodeFunctionResult, encodeFunctionData, encodePacked, parseAbi } from "viem";
import { longZero, mirrorCall, type MirrorDeps } from "./mirror.js";

// SaucerSwap V2, Hedera mainnet.
export const SAUCER = {
  quoter: "0.0.3949424",
  router: "0.0.3949434",
  usdc: "0.0.456858",
  whbar: "0.0.1456986",
  /** The only USDC/WHBAR V2 pool (fee 1500). */
  pool: "0.0.3964804",
  fee: 1500,
} as const;

export type Direction = "hbar_to_usdc" | "usdc_to_hbar";

export const ROUTER_ABI = parseAbi([
  "struct ExactInputParams { bytes path; address recipient; uint256 deadline; uint256 amountIn; uint256 amountOutMinimum; }",
  "function exactInput(ExactInputParams params) payable returns (uint256 amountOut)",
  "function unwrapWHBAR(uint256 amountMinimum, address recipient) payable",
  "function multicall(bytes[] data) payable returns (bytes[] results)",
]);

const QUOTER_ABI = parseAbi([
  "function quoteExactInput(bytes path, uint256 amountIn) returns (uint256 amountOut, uint160[] sqrtPriceX96AfterList, uint32[] initializedTicksCrossedList, uint256 gasEstimate)",
]);

const POOL_ABI = parseAbi([
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16, uint16, uint16, uint8, bool)",
  "function liquidity() view returns (uint128)",
  "function token0() view returns (address)",
]);

export function swapPath(dir: Direction): `0x${string}` {
  const [a, b] = dir === "hbar_to_usdc" ? [SAUCER.whbar, SAUCER.usdc] : [SAUCER.usdc, SAUCER.whbar];
  return encodePacked(["address", "uint24", "address"], [longZero(a), SAUCER.fee, longZero(b)]);
}

/** Atomic amounts: tinybars for HBAR (WHBAR has 8 decimals), 6 decimals for USDC. */
export type Quote = { amountIn: bigint; amountOut: bigint; source: "quoter" | "pool" };

/** quoted * (1 - slippage), floored. Throws rather than return 0. */
export function minOut(quoted: bigint, slippage: number): bigint {
  if (!(slippage >= 0 && slippage < 1)) throw new Error(`bad slippage ${slippage}`);
  const bps = BigInt(Math.round(slippage * 10_000));
  const out = (quoted * (10_000n - bps)) / 10_000n;
  if (out <= 0n) throw new Error("amountOutMinimum would be 0");
  return out;
}

const Q96 = 2n ** 96n;

/**
 * Exact-input output of a V3-style pool when the swap stays inside the current tick range.
 * USDC (0.0.456858) is token0 and WHBAR token1, so `usdc_to_hbar` is zeroForOne.
 */
export function poolAmountOut(dir: Direction, amountIn: bigint, sqrtPriceX96: bigint, liquidity: bigint, fee = SAUCER.fee): bigint {
  if (amountIn <= 0n || liquidity <= 0n) return 0n;
  const a = (amountIn * (1_000_000n - BigInt(fee))) / 1_000_000n;
  if (dir === "usdc_to_hbar") {
    const next = (liquidity * sqrtPriceX96) / (liquidity + (a * sqrtPriceX96) / Q96);
    return (liquidity * (sqrtPriceX96 - next)) / Q96;
  }
  const next = sqrtPriceX96 + (a * Q96) / liquidity;
  return (liquidity * Q96 * (next - sqrtPriceX96)) / next / sqrtPriceX96;
}

/** Pool mid price in USD per HBAR, assuming 1 USDC = 1 USD. */
export function midHbarUsd(sqrtPriceX96: bigint): number {
  // price = token1 atomic per token0 atomic = tinybars per micro-USDC.
  const p = Number(sqrtPriceX96) / Number(Q96);
  const tinybarPerMicro = p * p;
  // HBAR per USDC = tinybarPerMicro * 1e6 / 1e8.
  return 100 / tinybarPerMicro;
}

export type PoolState = { sqrtPriceX96: bigint; liquidity: bigint };

export async function readPool(deps: MirrorDeps = {}): Promise<PoolState> {
  const to = longZero(SAUCER.pool);
  const [slot0, liq, token0] = await Promise.all([
    mirrorCall({ to, data: encodeFunctionData({ abi: POOL_ABI, functionName: "slot0" }) }, deps),
    mirrorCall({ to, data: encodeFunctionData({ abi: POOL_ABI, functionName: "liquidity" }) }, deps),
    mirrorCall({ to, data: encodeFunctionData({ abi: POOL_ABI, functionName: "token0" }) }, deps),
  ]);
  const t0 = decodeFunctionResult({ abi: POOL_ABI, functionName: "token0", data: token0 });
  if (t0.toLowerCase() !== longZero(SAUCER.usdc)) throw new Error(`unexpected pool token0 ${t0}`);
  return {
    sqrtPriceX96: decodeFunctionResult({ abi: POOL_ABI, functionName: "slot0", data: slot0 })[0],
    liquidity: decodeFunctionResult({ abi: POOL_ABI, functionName: "liquidity", data: liq }),
  };
}

/**
 * QuoterV2 when the mirror node can run it; public endpoints refuse it (hashio blacklists the quoter, the
 * mirror node answers 429), so the pool's own state is the working fallback.
 */
export async function quoteExactIn(dir: Direction, amountIn: bigint, deps: MirrorDeps = {}): Promise<Quote> {
  try {
    const data = encodeFunctionData({ abi: QUOTER_ABI, functionName: "quoteExactInput", args: [swapPath(dir), amountIn] });
    const res = await mirrorCall({ to: longZero(SAUCER.quoter), data, gas: 1_000_000 }, deps);
    const [amountOut] = decodeFunctionResult({ abi: QUOTER_ABI, functionName: "quoteExactInput", data: res });
    return { amountIn, amountOut, source: "quoter" };
  } catch {
    const pool = await readPool(deps);
    return { amountIn, amountOut: poolAmountOut(dir, amountIn, pool.sqrtPriceX96, pool.liquidity), source: "pool" };
  }
}

/** USD per HBAR implied by a quote (USDC counted at 1 USD), fee included. */
export function impliedHbarUsd(dir: Direction, q: Quote): number {
  const hbar = Number(dir === "hbar_to_usdc" ? q.amountIn : q.amountOut) / 1e8;
  const usdc = Number(dir === "hbar_to_usdc" ? q.amountOut : q.amountIn) / 1e6;
  return hbar > 0 ? usdc / hbar : 0;
}

export function swapCalldata(
  dir: Direction,
  p: { amountIn: bigint; amountOutMinimum: bigint; recipient: `0x${string}`; deadline: bigint },
): `0x${string}` {
  if (p.amountOutMinimum <= 0n) throw new Error("amountOutMinimum must be positive");
  const router = longZero(SAUCER.router);
  if (dir === "hbar_to_usdc") {
    return encodeFunctionData({
      abi: ROUTER_ABI,
      functionName: "exactInput",
      args: [{ path: swapPath(dir), recipient: p.recipient, deadline: p.deadline, amountIn: p.amountIn, amountOutMinimum: p.amountOutMinimum }],
    });
  }
  // WHBAR goes to the router, which unwraps it and sends native HBAR to the recipient.
  const swap = encodeFunctionData({
    abi: ROUTER_ABI,
    functionName: "exactInput",
    args: [{ path: swapPath(dir), recipient: router, deadline: p.deadline, amountIn: p.amountIn, amountOutMinimum: p.amountOutMinimum }],
  });
  const unwrap = encodeFunctionData({ abi: ROUTER_ABI, functionName: "unwrapWHBAR", args: [p.amountOutMinimum, p.recipient] });
  return encodeFunctionData({ abi: ROUTER_ABI, functionName: "multicall", args: [[swap, unwrap]] });
}

/** amountOut from the router's return data for a calldata built by `swapCalldata`. */
export function decodeAmountOut(dir: Direction, result: `0x${string}`): bigint {
  if (dir === "hbar_to_usdc") return decodeFunctionResult({ abi: ROUTER_ABI, functionName: "exactInput", data: result });
  const [first] = decodeFunctionResult({ abi: ROUTER_ABI, functionName: "multicall", data: result });
  return decodeFunctionResult({ abi: ROUTER_ABI, functionName: "exactInput", data: first! });
}

/** Mirror node gas estimate of a swap from `from`; it overstates the gas used by about 10-15%. */
export async function estimateSwapGas(dir: Direction, from: `0x${string}`, amountIn: bigint, deps: MirrorDeps = {}): Promise<number> {
  const data = swapCalldata(dir, { amountIn, amountOutMinimum: 1n, recipient: from, deadline: BigInt(Math.floor(Date.now() / 1000) + 600) });
  const res = await mirrorCall({ from, to: longZero(SAUCER.router), data, value: dir === "hbar_to_usdc" ? Number(amountIn) : 0, estimate: true }, deps);
  const gas = Number(BigInt(res));
  if (!(gas > 0)) throw new Error(`bad gas estimate ${res}`);
  return gas;
}
