import {
  AccountAllowanceApproveTransaction,
  AccountUpdateTransaction,
  ContractExecuteTransaction,
  Hbar,
  HbarUnit,
  type Client,
} from "@hiero-ledger/sdk";
import { hexToBytes, bytesToHex, hexToBigInt } from "viem";
import type { Db } from "../db/index.js";
import { formatUsdc, insertEntry } from "../db/ledger.js";
import { hashscanTx } from "../explorer.js";
import type { ChainlinkReader } from "../treasury/chainlink.js";
import { longZero, mirrorCall, readAccount, type MirrorDeps } from "../treasury/mirror.js";
import {
  decodeAmountOut,
  impliedHbarUsd,
  minOut,
  quoteExactIn,
  SAUCER,
  swapCalldata,
  type Direction,
  type Quote,
} from "../treasury/saucerswap.js";
import type { Action } from "./actions.js";
import type { Limits } from "./guards.js";

/** Runs an allowed action; resolves to a short outcome detail, throws on failure. */
export type Executor = (a: Action, ctx: { decisionId: number }) => Promise<string>;

export type TreasuryDeps = {
  db: Db;
  client: Client;
  account: string;
  chainlink: ChainlinkReader;
  limits: Limits;
  mirror?: MirrorDeps;
  /** Defaults to the SaucerSwap quote: QuoterV2 or pool state. */
  quote?: (dir: Direction, amountIn: bigint) => Promise<Quote>;
  log?: (line: string) => void;
};

const GAS_FALLBACK = 600_000;
const GAS_MAX = 2_000_000;
// Hedera charges at least 80% of the gas limit, so the limit stays close to the estimate.
const GAS_HEADROOM = 1.2;

export function createTreasuryExecutor(deps: TreasuryDeps): Executor {
  const log = deps.log ?? ((l: string) => console.log(`[agent] ${l}`));
  const quote = deps.quote ?? ((dir, amt) => quoteExactIn(dir, amt, deps.mirror));
  const env = "mainnet" as const;

  async function stake(nodeId: number): Promise<string> {
    const res = await new AccountUpdateTransaction()
      .setAccountId(deps.account)
      .setStakedNodeId(nodeId)
      .setDeclineStakingReward(false)
      .execute(deps.client);
    const receipt = await res.getReceipt(deps.client);
    const txId = res.transactionId.toString();
    log(`staked ${deps.account} to node ${nodeId}: ${receipt.status.toString()} ${txId}`);
    return `staked to node ${nodeId}, tx ${txId}`;
  }

  async function swap(dir: Direction, amount: number, decisionId: number): Promise<string> {
    const hbarIn = dir === "hbar_to_usdc";
    const amountIn = hbarIn ? BigInt(Math.round(amount * 1e8)) : BigInt(Math.round(amount * 1e6));
    if (amountIn <= 0n) throw new Error("amount rounds to 0");
    const [q, cl, acct] = await Promise.all([quote(dir, amountIn), deps.chainlink("HBAR/USD"), readAccount(deps.account, SAUCER.usdc, deps.mirror)]);
    const implied = impliedHbarUsd(dir, q);
    const dev = Math.abs(implied - cl.price) / cl.price;
    if (dev > deps.limits.maxPriceDeviation) {
      throw new Error(`quote ${implied.toFixed(6)} vs Chainlink ${cl.price.toFixed(6)} deviates ${(dev * 100).toFixed(2)}%`);
    }
    const amountOutMinimum = minOut(q.amountOut, deps.limits.slippage);
    const router = longZero(SAUCER.router);
    const data = swapCalldata(dir, {
      amountIn,
      amountOutMinimum,
      recipient: acct.evmAddress,
      deadline: BigInt(Math.floor(Date.now() / 1000) + 600),
    });

    if (!hbarIn) {
      const approve = await new AccountAllowanceApproveTransaction()
        .approveTokenAllowance(SAUCER.usdc, deps.account, SAUCER.router, amountIn)
        .execute(deps.client);
      await approve.getReceipt(deps.client);
    }

    const sim = { from: acct.evmAddress, to: router, data, value: hbarIn ? Number(amountIn) : 0 };
    const simulatedOut = decodeAmountOut(dir, await mirrorCall({ ...sim, gas: GAS_MAX }, deps.mirror));
    if (simulatedOut < amountOutMinimum) throw new Error(`simulated output ${simulatedOut} below minimum ${amountOutMinimum}`);
    let gas = GAS_FALLBACK;
    try {
      const est = Number(hexToBigInt(await mirrorCall({ ...sim, estimate: true }, deps.mirror)));
      if (est > 0) gas = Math.min(GAS_MAX, Math.ceil(est * GAS_HEADROOM));
    } catch {
      // keep the fallback limit
    }

    let tx = new ContractExecuteTransaction().setContractId(SAUCER.router).setGas(gas).setFunctionParameters(hexToBytes(data));
    if (hbarIn) tx = tx.setPayableAmount(Hbar.from(amountIn.toString(), HbarUnit.Tinybar));
    const res = await tx.execute(deps.client);
    const record = await res.getRecord(deps.client);
    const txId = res.transactionId.toString();
    const resultBytes = record.contractFunctionResult?.bytes;
    let amountOut = amountOutMinimum;
    try {
      if (resultBytes && resultBytes.length > 0) amountOut = decodeAmountOut(dir, bytesToHex(resultBytes));
    } catch {
      // the minimum is guaranteed by the router
    }

    const hbarAmt = Number(hbarIn ? amountIn : amountOut) / 1e8;
    const usdcAmt = Number(hbarIn ? amountOut : amountIn) / 1e6;
    const valueIn = hbarIn ? hbarAmt * cl.price : usdcAmt;
    const valueOut = hbarIn ? usdcAmt : hbarAmt * cl.price;
    const note = `SaucerSwap V2: ${hbarIn ? `${hbarAmt} HBAR -> ${usdcAmt} USDC` : `${usdcAmt} USDC -> ${hbarAmt} HBAR`}; quote ${implied.toFixed(6)} USD/HBAR (${q.source}), Chainlink ${cl.price.toFixed(6)}, min out ${amountOutMinimum}`;
    insertEntry(deps.db, {
      env,
      kind: "swap",
      chain: "hedera",
      asset: hbarIn ? "USDC" : "HBAR",
      amount: hbarIn ? formatUsdc(amountOut) : hbarAmt.toFixed(8),
      usdValue: Math.round((valueOut - valueIn) * 1e6) / 1e6,
      txId,
      explorerUrl: hashscanTx(env, txId),
      decisionId,
      note,
    });
    log(`swap ${note} tx ${txId}`);
    return `${hbarIn ? `${hbarAmt} HBAR -> ${usdcAmt} USDC` : `${usdcAmt} USDC -> ${hbarAmt} HBAR`}, tx ${txId}`;
  }

  return async (a, ctx) => {
    switch (a.type) {
      case "stake_hbar":
        return stake(a.nodeId);
      case "swap_hbar_to_usdc":
        return swap("hbar_to_usdc", a.hbar, ctx.decisionId);
      case "swap_usdc_to_hbar":
        return swap("usdc_to_hbar", a.usdc, ctx.decisionId);
      case "bridge_to_base":
        throw new Error("bridge execution is disabled");
      case "hold":
        return "held";
    }
  };
}
