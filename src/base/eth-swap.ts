import { encodeFunctionData, erc20Abi, formatEther, getAddress, parseAbi, parseGwei, parseEventLogs, type Log, type PublicClient } from "viem";
import type { Env } from "../config.js";
import type { Db } from "../db/index.js";
import { formatUsdc, insertEntry } from "../db/ledger.js";
import { basescanTx } from "../explorer.js";
import { log as logger } from "../log.js";
import { minOut } from "../treasury/saucerswap.js";
import { bookBaseGas, waitForBaseReceipt, type BaseGasReceipt, type BaseWallet } from "./aave-exec.js";
import { BASE_USDC } from "./balance.js";
import { createBaseNonces, createBaseTxQueue, type BaseNonces, type BaseTxQueue } from "./tx-queue.js";

/** Uniswap v3 on Base: SwapRouter02, QuoterV2, WETH9 and the USDC/WETH 0.05% pool (token0 = WETH). */
export const UNI = {
  router: "0x2626664c2603336E57B271c5C0b26F421741e481",
  quoter: "0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a",
  weth: "0x4200000000000000000000000000000000000006",
  pool: "0xd0b53D9277642d899DF5C87A3966A349A798F224",
  fee: 500,
} as const;

/** Gas cost estimates per tx: measured gasUsed +20%. */
export const ETH_SWAP_GAS = { approve: 66_500, swap: 166_000 } as const;
/** Gas limits sent with each tx (measured gasUsed +30%): no estimateGas runs, since a lagging RPC node would estimate on stale state. */
export const ETH_SWAP_GAS_LIMIT = { approve: 72_000, swap: 180_000 } as const;

/** SwapRouter02 sentinel: the router keeps the output for a later call in the same multicall. */
const ADDRESS_THIS = "0x0000000000000000000000000000000000000002" as const;

/** SwapRouter02's exactInputSingle struct has no deadline; the deadline is multicall's. */
export const ROUTER_ABI = parseAbi([
  "function multicall(uint256 deadline, bytes[] data) payable returns (bytes[])",
  "function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountOut)",
  "function unwrapWETH9(uint256 amountMinimum, address recipient) payable",
]);
/** Non-view: callable only through eth_call (simulateContract). */
const QUOTER_ABI = parseAbi([
  "function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut,uint160 sqrtPriceX96After,uint32 initializedTicksCrossed,uint256 gasEstimate)",
]);
const WETH_ABI = parseAbi(["event Withdrawal(address indexed src, uint256 wad)"]);

export async function quoteUsdcToEth(pc: Pick<PublicClient, "simulateContract">, usdcAtomic: bigint): Promise<bigint> {
  const { result } = await pc.simulateContract({
    address: UNI.quoter,
    abi: QUOTER_ABI,
    functionName: "quoteExactInputSingle",
    args: [{ tokenIn: BASE_USDC, tokenOut: UNI.weth, amountIn: usdcAtomic, fee: UNI.fee, sqrtPriceLimitX96: 0n }],
  });
  return result[0];
}

type SwapParams = { usdcAtomic: bigint; minWei: bigint; recipient: `0x${string}`; deadline: bigint };

/** Multicall legs: exactInputSingle to ADDRESS_THIS, then unwrapWETH9 of all WETH to `recipient`. */
function swapLegs(p: SwapParams): readonly [`0x${string}`, `0x${string}`] {
  const swap = encodeFunctionData({
    abi: ROUTER_ABI,
    functionName: "exactInputSingle",
    args: [
      { tokenIn: BASE_USDC, tokenOut: UNI.weth, fee: UNI.fee, recipient: ADDRESS_THIS, amountIn: p.usdcAtomic, amountOutMinimum: p.minWei, sqrtPriceLimitX96: 0n },
    ],
  });
  return [swap, encodeFunctionData({ abi: ROUTER_ABI, functionName: "unwrapWETH9", args: [p.minWei, p.recipient] })];
}

export function ethSwapCalldata(p: SwapParams): `0x${string}` {
  return encodeFunctionData({ abi: ROUTER_ABI, functionName: "multicall", args: [p.deadline, swapLegs(p)] });
}

export type EthSwapExecutorDeps = {
  db: Db;
  env: Env;
  wallet: BaseWallet;
  limits: { maxBaseGasGwei: number; maxPriceDeviation: number; slippage: number };
  ethUsd: () => Promise<number>;
  /** Shared with every other executor of the same Base key; a private queue by default. */
  queue?: BaseTxQueue;
  /** Shared like `queue`; a private tracker by default. */
  nonces?: BaseNonces;
  log?: (line: string) => void;
};

export type EthSwapExecutor = {
  swap(usd: number, o?: { decisionId?: number; auto?: boolean }): Promise<string>;
};

type Write =
  | { address: typeof BASE_USDC; functionName: "approve"; args: readonly [`0x${string}`, bigint] }
  | { address: typeof UNI.router; functionName: "multicall"; args: readonly [bigint, readonly `0x${string}`[]] };

const TARGETS = new Set([getAddress(UNI.router), getAddress(BASE_USDC)]);
const msg = (e: unknown) => (e instanceof Error ? e.message.split("\n")[0] : String(e));

/** Swaps are serialized: ETH out falls back to a balance delta that a concurrent tx would skew. */
export function createEthSwapExecutor(d: EthSwapExecutorDeps): EthSwapExecutor {
  const { db, env, wallet } = d;
  const pc = wallet.publicClient;
  const maxFeeWei = parseGwei(d.limits.maxBaseGasGwei.toFixed(9));
  const log = d.log ?? ((l: string) => logger.info(`[eth-swap] ${l}`));
  const serial = d.queue ?? createBaseTxQueue();
  const nonces = d.nonces ?? createBaseNonces(() => pc.getTransactionCount({ address: wallet.address, blockTag: "pending" }));

  /** Sends one allowlisted call capped at maxBaseGasGwei, books its gas, throws on a reverted receipt. `onSent` runs once the tx is broadcast. */
  async function send(w: Write, ethUsd: number, decisionId?: number, onSent?: () => void): Promise<{ hash: `0x${string}`; logs: Log[]; feeWei: bigint }> {
    if (!TARGETS.has(getAddress(w.address))) throw new Error(`target ${w.address} is not allowlisted`);
    if (w.functionName === "approve" && getAddress(w.args[0]) !== getAddress(UNI.router)) {
      throw new Error(`approve spender ${w.args[0]} is not the Uniswap router`);
    }
    const abi = w.functionName === "approve" ? erc20Abi : ROUTER_ABI;
    const gas = BigInt(w.functionName === "approve" ? ETH_SWAP_GAS_LIMIT.approve : ETH_SWAP_GAS_LIMIT.swap);
    const hash = await nonces((nonce) =>
      wallet.walletClient.writeContract({ address: w.address, abi, functionName: w.functionName, args: w.args, maxFeePerGas: maxFeeWei, gas, nonce } as never),
    );
    onSent?.();
    const receipt = (await waitForBaseReceipt(pc, hash, log)) as unknown as BaseGasReceipt & { status: string; logs: Log[] };
    bookBaseGas(db, env, receipt, ethUsd, "swap gas", decisionId);
    if (receipt.status !== "success") throw new Error(`${w.functionName} tx ${hash} reverted`);
    return { hash, logs: receipt.logs, feeWei: receipt.gasUsed * receipt.effectiveGasPrice + (receipt.l1Fee ?? 0n) };
  }

  /** WETH the router unwrapped (WETH9 Withdrawal from the router); balance delta plus the swap's own fee when the receipt has none. */
  async function ethReceived(logs: Log[], before: bigint, feeWei: bigint): Promise<bigint> {
    const unwraps = parseEventLogs({ abi: WETH_ABI, eventName: "Withdrawal", logs }).filter(
      (l) => getAddress(l.address) === getAddress(UNI.weth) && getAddress(l.args.src) === getAddress(UNI.router),
    );
    if (unwraps.length > 0) return unwraps.reduce((s, l) => s + l.args.wad, 0n);
    return (await pc.getBalance({ address: wallet.address })) - before + feeWei;
  }

  async function swap(usd: number, o: { decisionId?: number; auto?: boolean } = {}): Promise<string> {
    const amount = BigInt(Math.round(usd * 1e6));
    if (amount <= 0n) throw new Error("amount rounds to 0");
    const gasPrice = await pc.getGasPrice();
    if (Number(gasPrice) / 1e9 > d.limits.maxBaseGasGwei) {
      throw new Error(`Base gas price ${(Number(gasPrice) / 1e9).toFixed(4)} gwei > ${d.limits.maxBaseGasGwei} gwei`);
    }
    const held = (await pc.readContract({ address: BASE_USDC, abi: erc20Abi, functionName: "balanceOf", args: [wallet.address] })) as bigint;
    if (held < amount) throw new Error(`only ${formatUsdc(held)} USDC on the Base wallet`);
    const [quote, ethUsd] = await Promise.all([quoteUsdcToEth(pc, amount), d.ethUsd()]);
    if (quote <= 0n) throw new Error("Uniswap quote is 0");
    const implied = Number(amount) / 1e6 / (Number(quote) / 1e18);
    const dev = Math.abs(implied - ethUsd) / ethUsd;
    if (dev > d.limits.maxPriceDeviation) {
      throw new Error(`quote ${implied.toFixed(2)} vs Chainlink ${ethUsd.toFixed(2)} USD/ETH deviates ${(dev * 100).toFixed(2)}%`);
    }
    const minWei = minOut(quote, d.limits.slippage);
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 600);
    const legs = swapLegs({ usdcAtomic: amount, minWei, recipient: wallet.address, deadline });

    let approved = false;
    let before: bigint;
    let res: { hash: `0x${string}`; logs: Log[]; feeWei: bigint };
    try {
      await send({ address: BASE_USDC, functionName: "approve", args: [UNI.router, amount] }, ethUsd, o.decisionId, () => (approved = true));
      before = await pc.getBalance({ address: wallet.address });
      res = await send({ address: UNI.router, functionName: "multicall", args: [deadline, legs] }, ethUsd, o.decisionId);
    } catch (e) {
      if (!approved) throw e;
      try {
        await send({ address: BASE_USDC, functionName: "approve", args: [UNI.router, 0n] }, ethUsd, o.decisionId);
      } catch (r) {
        log(`ALERT: could not revoke the USDC allowance of the Uniswap router: ${msg(r)}`);
      }
      throw e;
    }
    const out = await ethReceived(res.logs, before, res.feeWei);
    if (out <= 0n) throw new Error(`swap tx ${res.hash} delivered ${formatEther(out)} ETH`);
    const eth = formatEther(out);
    const note = `${o.auto ? "auto top-up" : "Uniswap v3 USDC->ETH"} ${formatUsdc(amount)} USDC -> ${eth} ETH; quote ${implied.toFixed(2)} USD/ETH, Chainlink ${ethUsd.toFixed(2)}, min out ${minWei}`;
    insertEntry(db, {
      env,
      kind: "swap",
      chain: "base",
      asset: "ETH",
      amount: eth,
      usdValue: Math.round(((Number(out) / 1e18) * ethUsd - Number(amount) / 1e6) * 1e9) / 1e9,
      counterparty: UNI.router,
      txId: res.hash,
      explorerUrl: basescanTx(res.hash),
      decisionId: o.decisionId,
      note,
    });
    log(`swap ${note}: ${res.hash}`);
    return `${formatUsdc(amount)} USDC -> ${eth} ETH, tx ${res.hash}`;
  }

  return { swap: (usd, o) => serial(() => swap(usd, o)) };
}
