import {
  AccountAllowanceApproveTransaction,
  AccountUpdateTransaction,
  ContractExecuteTransaction,
  Hbar,
  TokenAssociateTransaction,
  type Client,
} from "@hiero-ledger/sdk";
import { decodeFunctionResult, hexToBytes, bytesToHex, hexToBigInt } from "viem";
import type { createAaveExecutor } from "../base/aave-exec.js";
import type { createEthSwapExecutor } from "../base/eth-swap.js";
import { lpBasisUsd } from "../db/defi.js";
import type { Env } from "../config.js";
import type { Db } from "../db/index.js";
import { recordGasUsed } from "../db/gas.js";
import { formatUsdc, insertEntry } from "../db/ledger.js";
import { hashscanTx } from "../explorer.js";
import { BRIDGE_GAS_HBAR, BRIDGE_PCT_FEE, bridgeCalldata, bridgeEconomics, ETA_BRIDGE, ETA_BRIDGE_ID } from "../treasury/bridge.js";
import type { ChainlinkReader } from "../treasury/chainlink.js";
import { longZero, MIRROR_BASE, mirrorCall, readAccount, type MirrorDeps } from "../treasury/mirror.js";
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
import {
  addLiquidityCalldata,
  hbarForUsdc,
  LP_ADD_GAS,
  LP_ASSOCIATE_FEE_USD,
  LP_REMOVE_GAS_LIMIT,
  pairHbarUsd,
  readLpPosition,
  readPair,
  removeLiquidityCalldata,
  ROUTER_V1_ABI,
  SAUCER_V1,
} from "../treasury/saucerswap-v1.js";
import type { Action } from "./actions.js";
import type { Limits } from "./guards.js";
import { DEFAULT_APPROVE_FEE_HBAR, DEFAULT_GAS_PRICE_TINYBAR } from "./fees.js";
import { log as logger } from "../log.js";

/** Runs an allowed action; resolves to a short outcome detail, throws on failure. */
export type Executor = (a: Action, ctx: { decisionId: number }) => Promise<string>;

/** The signed Hedera transactions the executor sends. Each resolves once the transaction succeeded and throws otherwise. */
export type HederaOps = {
  stake: (nodeId: number) => Promise<string>;
  /** Associates `token` with the account; resolves to the tx id, or "already associated". */
  associateToken: (token: string) => Promise<string>;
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
    associateToken: async (token) => {
      try {
        const res = await new TokenAssociateTransaction().setAccountId(account).setTokenIds([token]).execute(client);
        await res.getReceipt(client);
        return res.transactionId.toString();
      } catch (e) {
        if (String(e instanceof Error ? e.message : e).includes("TOKEN_ALREADY_ASSOCIATED_TO_ACCOUNT")) return "already associated";
        throw e;
      }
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

/** Aave and the ETH gas swap on Base; shared by the mainnet and TEE executors. */
export type BaseDefi = { aave: ReturnType<typeof createAaveExecutor>; ethSwap: ReturnType<typeof createEthSwapExecutor> };

/** Runs a Base DeFi action; undefined for any other action. */
export function runBaseDefi(a: Action, d: BaseDefi, decisionId: number): Promise<string> | undefined {
  switch (a.type) {
    case "aave_supply":
      return d.aave.supply(a.usd, decisionId);
    case "aave_withdraw":
      return d.aave.withdraw(a.usd, { decisionId });
    case "swap_usdc_to_eth":
      return d.ethSwap.swap(a.usd, { decisionId });
    default:
      return undefined;
  }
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
  /** Base DeFi actions are refused without it. */
  baseDefi?: BaseDefi;
  /** Defaults to SAUCER_V1[env]; the pair reads and calldata always use SAUCER_V1[env], so an override must match it. */
  saucerV1?: (typeof SAUCER_V1)[Env];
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

  async function gasFor(
    sim: { from: string; to: string; data: string; value: number },
    fallback = GAS_FALLBACK,
    max = GAS_MAX,
    mirror: MirrorDeps | undefined = deps.mirror,
  ): Promise<number> {
    try {
      const est = Number(hexToBigInt(await mirrorCall({ ...sim, estimate: true }, mirror)));
      if (est > 0) return Math.min(max, Math.ceil(est * GAS_HEADROOM));
    } catch {
      // keep the fallback limit
    }
    return fallback;
  }

  /**
   * Approves exactly `amount` of `token` (USDC by default) to `spender`, then runs `body`. The real-calldata simulation needs the allowance
   * (the contract pulls the USDC with transferFrom), so it runs inside `body`; the allowance is set back to 0 unless
   * `body` completed, so a refused or failed call never leaves one behind.
   */
  async function withAllowance<T>(spender: string, amount: bigint, body: () => Promise<T>, token: string = SAUCER.usdc): Promise<T> {
    await deps.ops.approveToken(token, spender, amount);
    let done = false;
    try {
      const out = await body();
      done = true;
      return out;
    } finally {
      if (!done) {
        try {
          await deps.ops.approveToken(token, spender, 0n);
        } catch (e) {
          log(`ALERT: could not revoke the ${token} allowance of ${spender}: ${msg(e)}`);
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
    const res = hbarIn ? await run() : await withAllowance(SAUCER.router, amountIn, run);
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
    const res = await withAllowance(ETA_BRIDGE_ID, amount, async () => {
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

  const v1 = deps.saucerV1 ?? SAUCER_V1[env];
  const v1Mirror: MirrorDeps = { ...deps.mirror, mirrorBase: deps.mirror?.mirrorBase ?? MIRROR_BASE[env] };

  async function lpAdd(usd: number, decisionId: number): Promise<string> {
    const usdcAtomic = BigInt(Math.round(usd * 1e6));
    if (usdcAtomic <= 0n) throw new Error("amount rounds to 0");
    const [pair, pos, cl, acct] = await Promise.all([
      readPair(env, v1Mirror),
      readLpPosition(env, deps.account, v1Mirror),
      deps.chainlink("HBAR/USD"),
      readAccount(deps.account, v1.usdc, v1Mirror),
    ]);
    const px = pairHbarUsd(pair);
    const dev = Math.abs(px - cl.price) / cl.price;
    if (dev > deps.limits.maxPriceDeviation) {
      throw new Error(`V1 pair ${px.toFixed(6)} vs Chainlink ${cl.price.toFixed(6)} deviates ${(dev * 100).toFixed(2)}%`);
    }
    if (acct.usdcAtomic < usdcAtomic) throw new Error(`only ${formatUsdc(acct.usdcAtomic)} USDC on the account`);
    const tinybar = hbarForUsdc(usdcAtomic, pair);
    if (tinybar <= 0n) throw new Error("HBAR side rounds to 0");
    const feeHbar = (pos.associated ? 0 : LP_ASSOCIATE_FEE_USD / cl.price) + DEFAULT_APPROVE_FEE_HBAR + (LP_ADD_GAS * GAS_HEADROOM * DEFAULT_GAS_PRICE_TINYBAR) / 1e8;
    const left = acct.hbar - Number(tinybar) / 1e8 - feeHbar;
    if (left < deps.limits.minHbarReserve) {
      throw new Error(`adding ${Number(tinybar) / 1e8} HBAR + ~${feeHbar.toFixed(2)} HBAR fees would leave ${left.toFixed(2)} HBAR, reserve is ${deps.limits.minHbarReserve} HBAR`);
    }
    if (!pos.associated) await deps.ops.associateToken(v1.lpToken);
    const data = addLiquidityCalldata(env, {
      usdcAtomic,
      tinybar,
      slippage: deps.limits.slippage,
      to: acct.evmAddress,
      deadline: BigInt(Math.floor(Date.now() / 1000) + 600),
    });
    const sim = { from: acct.evmAddress, to: longZero(v1.router), data, value: Number(tinybar) };
    const res = await withAllowance(
      v1.router,
      usdcAtomic,
      async () => {
        await mirrorCall({ ...sim, gas: GAS_MAX }, v1Mirror);
        const gas = await gasFor(sim, GAS_FALLBACK, GAS_MAX, v1Mirror);
        return deps.ops.contractExecute({ contractId: v1.router, gas, data, payableTinybar: tinybar });
      },
      v1.usdc,
    );
    if (res.gasUsed) recordGasUsed(deps.db, "lp_add", res.gasUsed, res.txId);
    let usdcIn = usdcAtomic;
    let tinyIn = tinybar;
    let minted: bigint | null = null;
    try {
      if (res.result) [usdcIn, tinyIn, minted] = decodeFunctionResult({ abi: ROUTER_V1_ABI, functionName: "addLiquidityETH", data: res.result });
    } catch {
      // the desired amounts are the upper bound the router takes
    }
    const hbarIn = Number(tinyIn) / 1e8;
    const note = `SaucerSwap V1 add liquidity: ${formatUsdc(usdcIn)} USDC + ${hbarIn} HBAR, minted ${minted ?? "?"} LP; pair ${px.toFixed(6)} USD/HBAR, Chainlink ${cl.price.toFixed(6)}`;
    const row = (asset: "USDC" | "HBAR", amount: string, usdValue: number) =>
      insertEntry(deps.db, { env, kind: "transfer", chain: "hedera", asset, amount, usdValue, counterparty: v1.pair, txId: res.txId, explorerUrl: hashscanTx(env, res.txId), decisionId, note });
    row("USDC", formatUsdc(-usdcIn), -Number(usdcIn) / 1e6);
    row("HBAR", (-hbarIn).toFixed(8), -Math.round(hbarIn * cl.price * 1e6) / 1e6);
    log(`lp ${note} tx ${res.txId}`);
    return `added ${formatUsdc(usdcIn)} USDC + ${hbarIn} HBAR to the SaucerSwap V1 pool, tx ${res.txId}`;
  }

  async function lpRemove(share: number, decisionId: number): Promise<string> {
    if (!(Number.isFinite(share) && share > 0 && share <= 1)) throw new Error("share must be above 0 and at most 1");
    const [pair, pos, cl, acct] = await Promise.all([
      readPair(env, v1Mirror),
      readLpPosition(env, deps.account, v1Mirror),
      deps.chainlink("HBAR/USD"),
      readAccount(deps.account, v1.usdc, v1Mirror),
    ]);
    if (pos.lpAtomic <= 0n) throw new Error("no LP tokens on the account");
    const lp = share === 1 ? pos.lpAtomic : (pos.lpAtomic * BigInt(Math.round(share * 1e6))) / 1_000_000n;
    if (lp <= 0n || pair.lpSupply <= 0n) throw new Error("LP amount rounds to 0");
    const expUsdc = (lp * pair.usdcAtomic) / pair.lpSupply;
    const expTiny = (lp * pair.tinybar) / pair.lpSupply;
    const minUsdc = minOut(expUsdc, deps.limits.slippage);
    const minTinybar = minOut(expTiny, deps.limits.slippage);
    const data = removeLiquidityCalldata(env, { lpAtomic: lp, minUsdc, minTinybar, to: acct.evmAddress, deadline: BigInt(Math.floor(Date.now() / 1000) + 600) });
    const sim = { from: acct.evmAddress, to: longZero(v1.router), data, value: 0 };
    const res = await withAllowance(
      v1.router,
      lp,
      async () => {
        await mirrorCall({ ...sim, gas: LP_REMOVE_GAS_LIMIT }, v1Mirror);
        const gas = await gasFor(sim, LP_REMOVE_GAS_LIMIT, LP_REMOVE_GAS_LIMIT, v1Mirror);
        return deps.ops.contractExecute({ contractId: v1.router, gas, data });
      },
      v1.lpToken,
    );
    if (res.gasUsed) recordGasUsed(deps.db, "lp_remove", res.gasUsed, res.txId);
    let usdcOut = minUsdc;
    let tinyOut = minTinybar;
    try {
      if (res.result) [usdcOut, tinyOut] = decodeFunctionResult({ abi: ROUTER_V1_ABI, functionName: "removeLiquidityETH", data: res.result });
    } catch {
      // the minimums are guaranteed by the router
    }
    const usdcUsd = Number(usdcOut) / 1e6;
    const hbarOut = Number(tinyOut) / 1e8;
    const valueOut = usdcUsd + hbarOut * cl.price;
    const basis = lpBasisUsd(deps.db, env, v1.pair);
    // Basis <= 0 with LP tokens held means the books lost the adds: the whole value out is principal.
    const basisShare = basis > 0 ? (lp === pos.lpAtomic ? basis : (basis * Number(lp)) / Number(pos.lpAtomic)) : valueOut;
    const usdcBasis = valueOut > 0 ? Math.round(((basisShare * usdcUsd) / valueOut) * 1e6) / 1e6 : 0;
    const hbarBasis = Math.round((basisShare - usdcBasis) * 1e6) / 1e6;
    const gain = Math.round((valueOut - basisShare) * 1e6) / 1e6;
    const note = `SaucerSwap V1 remove liquidity: ${lp} LP -> ${formatUsdc(usdcOut)} USDC + ${hbarOut} HBAR (~$${valueOut.toFixed(4)}), basis $${basisShare.toFixed(4)}`;
    const row = (kind: "transfer" | "yield", asset: "USDC" | "HBAR", amount: string, usdValue: number) =>
      insertEntry(deps.db, { env, kind, chain: "hedera", asset, amount, usdValue, counterparty: v1.pair, txId: res.txId, explorerUrl: hashscanTx(env, res.txId), decisionId, note });
    row("transfer", "USDC", formatUsdc(usdcOut), usdcBasis);
    row("transfer", "HBAR", hbarOut.toFixed(8), hbarBasis);
    if (gain !== 0) row("yield", "USDC", gain.toFixed(6), gain);
    log(`lp ${note} tx ${res.txId}`);
    return `removed ${lp} LP: ${formatUsdc(usdcOut)} USDC + ${hbarOut} HBAR (gain $${gain.toFixed(4)}), tx ${res.txId}`;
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
      case "aave_supply":
      case "aave_withdraw":
      case "swap_usdc_to_eth":
        if (!deps.baseDefi) throw new Error("Base DeFi is not configured");
        return runBaseDefi(a, deps.baseDefi, ctx.decisionId)!;
      case "saucerswap_add_liquidity":
        return lpAdd(a.usd, ctx.decisionId);
      case "saucerswap_remove_liquidity":
        return lpRemove(a.share, ctx.decisionId);
      case "buy_compute_credits":
        throw new Error("buy_compute_credits is only available in the TEE");
      case "hold":
        return "held";
    }
  };
}
