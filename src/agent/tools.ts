import {
  AccountAllowanceApproveTransaction,
  AccountUpdateTransaction,
  ContractExecuteTransaction,
  Hbar,
  type Client,
} from "@hiero-ledger/sdk";
import { hexToBytes, bytesToHex, hexToBigInt } from "viem";
import type { Env } from "../config.js";
import type { Db } from "../db/index.js";
import { recordGasUsed } from "../db/gas.js";
import { formatUsdc, insertEntry } from "../db/ledger.js";
import { hashscanTx } from "../explorer.js";
import { BRIDGE_GAS_HBAR, BRIDGE_PCT_FEE, bridgeCalldata, bridgeEconomics, ETA_BRIDGE, ETA_BRIDGE_ID } from "../treasury/bridge.js";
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
import { log as logger } from "../log.js";

/** Runs an allowed action; resolves to a short outcome detail, throws on failure. */
export type Executor = (a: Action, ctx: { decisionId: number }) => Promise<string>;

/** The signed Hedera transactions the executor sends. Each resolves once the transaction succeeded and throws otherwise. */
export type HederaOps = {
  stake: (nodeId: number) => Promise<string>;
  /** Sets the token allowance of `spender` to exactly `amount` (0 revokes it); resolves to the tx id. */
  approveToken: (token: string, spender: string, amount: bigint) => Promise<string>;
  contractExecute: (p: { contractId: string; gas: number; data: `0x${string}`; payableTinybar?: bigint }) => Promise<{ txId: string; result?: `0x${string}`; gasUsed?: number }>;
};

export function sdkOps(client: Client, account: string): HederaOps {
  return {
    stake: async (nodeId) => {
      const res = await new AccountUpdateTransaction().setAccountId(account).setStakedNodeId(nodeId).setDeclineStakingReward(false).execute(client);
      await res.getReceipt(client);
      return res.transactionId.toString();
    },
    approveToken: async (token, spender, amount) => {
      const res = await new AccountAllowanceApproveTransaction().approveTokenAllowance(token, account, spender, amount).execute(client);
      await res.getReceipt(client);
      return res.transactionId.toString();
    },
    contractExecute: async ({ contractId, gas, data, payableTinybar }) => {
      let tx = new ContractExecuteTransaction().setContractId(contractId).setGas(gas).setFunctionParameters(hexToBytes(data));
      if (payableTinybar !== undefined) tx = tx.setPayableAmount(Hbar.fromTinybars(payableTinybar.toString()));
      const res = await tx.execute(client);
      const record = await res.getRecord(client);
      const fr = record.contractFunctionResult;
      const bytes = fr?.bytes;
      const gasUsed = fr?.gasUsed != null ? Number(fr.gasUsed.toString()) : undefined;
      return { txId: res.transactionId.toString(), result: bytes && bytes.length > 0 ? bytesToHex(bytes) : undefined, gasUsed };
    },
  };
}

export type TreasuryDeps = {
  db: Db;
  env: Env;
  ops: HederaOps;
  account: string;
  chainlink: ChainlinkReader;
  limits: Limits;
  mirror?: MirrorDeps;
  /** Defaults to the SaucerSwap quote: QuoterV2 or pool state. */
  quote?: (dir: Direction, amountIn: bigint) => Promise<Quote>;
  /** The agent's Base address: the bridge receiver. Bridging is refused without it. */
  baseReceiver?: `0x${string}`;
  /** Native bridge fee in tinybars. Bridging is refused without it. */
  quoteBridgeFee?: (usdcAtomic: bigint, receiver: `0x${string}`) => Promise<bigint>;
  /** USDC the Base side of the bridge can release, atomic. */
  bridgeLiquidity?: () => Promise<bigint>;
  log?: (line: string) => void;
};

const GAS_FALLBACK = 600_000;
const GAS_MAX = 2_000_000;
// Only consumed gas is charged (HIP-1249); the headroom covers estimate drift between simulation and execution.
const GAS_HEADROOM = 1.2;

const msg = (e: unknown) => (e instanceof Error ? e.message.split("\n")[0]! : String(e)).slice(0, 200);

/** Bridges of `env` in the ledger since the start of the current UTC day. */
function bridgesToday(db: Db, env: Env, now = Date.now()): number {
  const dayStart = new Date(now);
  dayStart.setUTCHours(0, 0, 0, 0);
  return (db.prepare(`SELECT COUNT(*) AS n FROM ledger_entries WHERE env = ? AND kind = 'bridge' AND ts >= ?`).get(env, dayStart.toISOString()) as { n: number }).n;
}

export function createTreasuryExecutor(deps: TreasuryDeps): Executor {
  const log = deps.log ?? ((l: string) => logger.info(`[agent] ${l}`));
  const quote = deps.quote ?? ((dir, amt) => quoteExactIn(dir, amt, deps.mirror));
  const env = deps.env;

  async function gasFor(sim: { from: string; to: string; data: string; value: number }): Promise<number> {
    try {
      const est = Number(hexToBigInt(await mirrorCall({ ...sim, estimate: true }, deps.mirror)));
      if (est > 0) return Math.min(GAS_MAX, Math.ceil(est * GAS_HEADROOM));
    } catch {
      // keep the fallback limit
    }
    return GAS_FALLBACK;
  }

  /**
   * Approves exactly `amount` of USDC to `spender`, then runs `body`. The real-calldata simulation needs the allowance
   * (the contract pulls the USDC with transferFrom), so it runs inside `body`; the allowance is set back to 0 unless
   * `body` completed, so a refused or failed call never leaves one behind.
   */
  async function withUsdcAllowance<T>(spender: string, amount: bigint, body: () => Promise<T>): Promise<T> {
    await deps.ops.approveToken(SAUCER.usdc, spender, amount);
    let done = false;
    try {
      const out = await body();
      done = true;
      return out;
    } finally {
      if (!done) {
        try {
          await deps.ops.approveToken(SAUCER.usdc, spender, 0n);
        } catch (e) {
          log(`ALERT: could not revoke the USDC allowance of ${spender}: ${msg(e)}`);
        }
      }
    }
  }

  async function stake(nodeId: number): Promise<string> {
    const txId = await deps.ops.stake(nodeId);
    log(`staked ${deps.account} to node ${nodeId}: ${txId}`);
    return `staked to node ${nodeId}, tx ${txId}`;
  }

  async function swap(dir: Direction, amount: number, decisionId: number): Promise<string> {
    const hbarIn = dir === "hbar_to_usdc";
    const amountIn = hbarIn ? BigInt(Math.round(amount * 1e8)) : BigInt(Math.round(amount * 1e6));
    if (amountIn <= 0n) throw new Error("amount rounds to 0");
    const [q, cl, acct] = await Promise.all([quote(dir, amountIn), deps.chainlink("HBAR/USD"), readAccount(deps.account, SAUCER.usdc, deps.mirror)]);
    if (!hbarIn && acct.usdcAtomic < amountIn) throw new Error(`only ${formatUsdc(acct.usdcAtomic)} USDC on the account`);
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
    const sim = { from: acct.evmAddress, to: router, data, value: hbarIn ? Number(amountIn) : 0 };

    const run = async () => {
      const simulatedOut = decodeAmountOut(dir, await mirrorCall({ ...sim, gas: GAS_MAX }, deps.mirror));
      if (simulatedOut < amountOutMinimum) throw new Error(`simulated output ${simulatedOut} below minimum ${amountOutMinimum}`);
      const gas = await gasFor(sim);
      return deps.ops.contractExecute({ contractId: SAUCER.router, gas, data, payableTinybar: hbarIn ? amountIn : undefined });
    };
    const res = hbarIn ? await run() : await withUsdcAllowance(SAUCER.router, amountIn, run);
    const txId = res.txId;
    if (res.gasUsed) recordGasUsed(deps.db, hbarIn ? "swap_hbar_to_usdc" : "swap_usdc_to_hbar", res.gasUsed, txId);
    let amountOut = amountOutMinimum;
    try {
      if (res.result) amountOut = decodeAmountOut(dir, res.result);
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

  async function bridge(usdc: number, decisionId: number): Promise<string> {
    const receiver = deps.baseReceiver;
    if (!receiver || !deps.quoteBridgeFee) throw new Error("bridge is not configured");
    const amount = BigInt(Math.round(usdc * 1e6));
    if (amount <= 0n) throw new Error("amount rounds to 0");
    const [acct, cl, liquidity] = await Promise.all([
      readAccount(deps.account, SAUCER.usdc, deps.mirror),
      deps.chainlink("HBAR/USD"),
      deps.bridgeLiquidity?.(),
    ]);
    if (acct.usdcAtomic < amount) throw new Error(`only ${formatUsdc(acct.usdcAtomic)} USDC on the account`);
    const sent = bridgesToday(deps.db, env);
    if (sent >= deps.limits.maxBridgesPerDay) throw new Error(`${sent} bridge already ran today, max ${deps.limits.maxBridgesPerDay} per UTC day`);
    if (liquidity !== undefined && liquidity < amount) throw new Error(`the Base side of the bridge holds only ${formatUsdc(liquidity)} USDC`);
    const fee = await deps.quoteBridgeFee(amount, receiver);
    const feeHbar = Number(fee) / 1e8;
    const feeUsd = feeHbar * cl.price;
    const share = bridgeEconomics(usdc, feeUsd).feeShare;
    if (share > deps.limits.bridgeMaxFeeShare) {
      throw new Error(`fresh quote ${feeHbar.toFixed(2)} HBAR makes the fee share ${(share * 100).toFixed(2)}% > ${deps.limits.bridgeMaxFeeShare * 100}%`);
    }
    if (acct.hbar - feeHbar - BRIDGE_GAS_HBAR < deps.limits.minHbarReserve) {
      throw new Error(`fee ${feeHbar.toFixed(2)} HBAR + ~${BRIDGE_GAS_HBAR} HBAR gas would leave ${(acct.hbar - feeHbar - BRIDGE_GAS_HBAR).toFixed(2)} HBAR, reserve is ${deps.limits.minHbarReserve} HBAR`);
    }
    const data = bridgeCalldata(amount, receiver);
    // The mirror node's contracts/call takes value in tinybars, like the SDK's payable amount.
    const sim = { from: acct.evmAddress, to: ETA_BRIDGE, data, value: Number(fee) };
    const res = await withUsdcAllowance(ETA_BRIDGE_ID, amount, async () => {
      await mirrorCall({ ...sim, gas: GAS_MAX }, deps.mirror);
      const gas = await gasFor(sim);
      return deps.ops.contractExecute({ contractId: ETA_BRIDGE_ID, gas, data, payableTinybar: fee });
    });

    if (res.gasUsed) recordGasUsed(deps.db, "bridge_to_base", res.gasUsed, res.txId);
    const pctUsdc = usdc * BRIDGE_PCT_FEE;
    const totalUsd = Math.round((feeUsd + pctUsdc) * 1e6) / 1e6;
    const note = `EtaBridge (LayerZero) Hedera -> Base: ${formatUsdc(amount)} USDC to ${receiver}; fee ${feeHbar.toFixed(4)} HBAR (~$${feeUsd.toFixed(4)}) + 0.5% (${pctUsdc.toFixed(6)} USDC), ${(share * 100).toFixed(2)}% of the amount`;
    insertEntry(deps.db, {
      env,
      kind: "bridge",
      chain: "hedera",
      asset: "USDC",
      amount: formatUsdc(-amount),
      usdValue: -totalUsd,
      counterparty: receiver,
      txId: res.txId,
      explorerUrl: hashscanTx(env, res.txId),
      decisionId,
      note,
    });
    log(`bridge ${note} tx ${res.txId}`);
    return `bridged ${formatUsdc(amount)} USDC to Base ${receiver}, fee ${feeHbar.toFixed(2)} HBAR, tx ${res.txId}`;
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
        return bridge(a.usdc, ctx.decisionId);
      case "buy_compute_credits":
        throw new Error("buy_compute_credits is only available in the TEE");
      case "hold":
        return "held";
    }
  };
}
