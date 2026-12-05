import {
  erc20Abi,
  formatEther,
  getAddress,
  parseGwei,
  maxUint256,
  parseEventLogs,
  type Account,
  type Chain,
  type Log,
  type PublicClient,
  type Transport,
  type WalletClient,
} from "viem";
import type { Env } from "../config.js";
import type { Db } from "../db/index.js";
import { AAVE_UNKNOWN_PRINCIPAL, aavePrincipalUsd } from "../db/defi.js";
import { formatUsdc, insertEntry } from "../db/ledger.js";
import { basescanTx } from "../explorer.js";
import { log as logger } from "../log.js";
import { AAVE_GAS_LIMIT, AAVE_POOL, BASE_USDC, POOL_ABI, readAavePosition } from "./aave.js";
import { createBaseNonces, createBaseTxQueue, type BaseNonces, type BaseTxQueue } from "./tx-queue.js";

/** Shape of `baseAccount(cfg)`. */
export type BaseWallet = {
  address: `0x${string}`;
  publicClient: Pick<PublicClient, "readContract" | "getGasPrice" | "waitForTransactionReceipt" | "getBalance" | "simulateContract" | "getTransactionCount">;
  walletClient: Pick<WalletClient<Transport, Chain, Account>, "writeContract">;
};

const msg = (e: unknown) => (e instanceof Error ? e.message.split("\n")[0] : String(e));

/** OP-stack receipts carry the L1 data fee as `l1Fee`; absent or null counts as 0. */
export type BaseGasReceipt = { gasUsed: bigint; effectiveGasPrice: bigint; l1Fee?: bigint | null; transactionHash: `0x${string}` };

export function bookBaseGas(db: Db, env: Env, receipt: BaseGasReceipt, ethUsd: number, note: string, decisionId?: number): void {
  const wei = receipt.gasUsed * receipt.effectiveGasPrice + (receipt.l1Fee ?? 0n);
  insertEntry(db, {
    env,
    kind: "trading_fee",
    chain: "base",
    asset: "ETH",
    amount: `-${formatEther(wei)}`,
    usdValue: -Math.round(((Number(wei) / 1e18) * ethUsd) * 1e9) / 1e9,
    txId: receipt.transactionHash,
    explorerUrl: basescanTx(receipt.transactionHash),
    decisionId,
    note,
  });
}

/** Re-waits on the same hash when a wait throws: the tx is already sent, so it is never resent. ALERT log on the last failure. */
export async function waitForBaseReceipt(
  pc: Pick<PublicClient, "waitForTransactionReceipt">,
  hash: `0x${string}`,
  log: (line: string) => void,
  retries = 2,
): Promise<Awaited<ReturnType<PublicClient["waitForTransactionReceipt"]>>> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await pc.waitForTransactionReceipt({ hash });
    } catch (e) {
      if (attempt >= retries) {
        log(`ALERT: no receipt for Base tx ${hash} after ${attempt + 1} waits: ${msg(e)}`);
        throw e;
      }
    }
  }
}

export type AaveExecutorDeps = {
  db: Db;
  env: Env;
  wallet: BaseWallet;
  limits: { maxBaseGasGwei: number };
  ethUsd: () => Promise<number>;
  /** Shared with every other executor of the same Base key; a private queue by default. */
  queue?: BaseTxQueue;
  /** Shared like `queue`; a private tracker by default. */
  nonces?: BaseNonces;
  log?: (line: string) => void;
};

export type AaveExecutor = {
  supply(usd: number, decisionId?: number): Promise<string>;
  withdraw(usd: number | "all", o?: { decisionId?: number; auto?: boolean }): Promise<string>;
};

type Write = { address: `0x${string}`; functionName: "approve" | "supply" | "withdraw"; args: readonly unknown[] };

const TARGETS = new Set([getAddress(AAVE_POOL), getAddress(BASE_USDC)]);

/** Calls are serialized: the principal share of a withdraw depends on the aToken balance read before it. */
export function createAaveExecutor(d: AaveExecutorDeps): AaveExecutor {
  const { db, env, wallet } = d;
  const pc = wallet.publicClient;
  const maxFeeWei = parseGwei(d.limits.maxBaseGasGwei.toFixed(9));
  const log = d.log ?? ((l: string) => logger.info(`[aave] ${l}`));
  const serial = d.queue ?? createBaseTxQueue();
  const nonces = d.nonces ?? createBaseNonces(() => pc.getTransactionCount({ address: wallet.address, blockTag: "pending" }));

  const usdcBalance = () => pc.readContract({ address: BASE_USDC, abi: erc20Abi, functionName: "balanceOf", args: [wallet.address] });

  /** Gas-price guard and ETH/USD read, before any tx. */
  async function preflight(): Promise<number> {
    const gasPrice = await pc.getGasPrice();
    if (Number(gasPrice) / 1e9 > d.limits.maxBaseGasGwei) {
      throw new Error(`Base gas price ${(Number(gasPrice) / 1e9).toFixed(4)} gwei > ${d.limits.maxBaseGasGwei} gwei`);
    }
    return d.ethUsd();
  }

  /** Sends one allowlisted call capped at maxBaseGasGwei, books its gas, throws on a reverted receipt. `onSent` runs once the tx is broadcast. */
  async function send(w: Write, ethUsd: number, decisionId?: number, onSent?: () => void): Promise<{ hash: `0x${string}`; logs: Log[] }> {
    if (!TARGETS.has(getAddress(w.address))) throw new Error(`target ${w.address} is not allowlisted`);
    if (w.functionName === "approve" && getAddress(w.args[0] as string) !== getAddress(AAVE_POOL)) {
      throw new Error(`approve spender ${String(w.args[0])} is not the Aave pool`);
    }
    const abi = w.functionName === "approve" ? erc20Abi : POOL_ABI;
    const gas = BigInt(AAVE_GAS_LIMIT[w.functionName]);
    const hash = await nonces((nonce) =>
      wallet.walletClient.writeContract({ address: w.address, abi, functionName: w.functionName, args: w.args, maxFeePerGas: maxFeeWei, gas, nonce } as never),
    );
    onSent?.();
    const receipt = await waitForBaseReceipt(pc, hash, log);
    bookBaseGas(db, env, receipt as BaseGasReceipt, ethUsd, "Aave gas", decisionId);
    if (receipt.status !== "success") throw new Error(`${w.functionName} tx ${hash} reverted`);
    return { hash, logs: receipt.logs as Log[] };
  }

  async function supply(usd: number, decisionId?: number): Promise<string> {
    const amount = BigInt(Math.round(usd * 1e6));
    if (amount <= 0n) throw new Error("amount rounds to 0");
    const ethUsd = await preflight();
    const pos = await readAavePosition(pc, wallet.address);
    if (!pos.flags.active) throw new Error("Aave USDC reserve is not active");
    if (pos.flags.frozen) throw new Error("Aave USDC reserve is frozen");
    if (pos.flags.paused) throw new Error("Aave USDC reserve is paused");
    const held = await usdcBalance();
    if (held < amount) throw new Error(`only ${formatUsdc(held)} USDC on the Base wallet`);

    let approved = false;
    let hash: `0x${string}`;
    try {
      await send({ address: BASE_USDC, functionName: "approve", args: [AAVE_POOL, amount] }, ethUsd, decisionId, () => (approved = true));
      ({ hash } = await send({ address: AAVE_POOL, functionName: "supply", args: [BASE_USDC, amount, wallet.address, 0] }, ethUsd, decisionId));
    } catch (e) {
      if (!approved) throw e;
      try {
        await send({ address: BASE_USDC, functionName: "approve", args: [AAVE_POOL, 0n] }, ethUsd, decisionId);
      } catch (r) {
        log(`ALERT: could not revoke the USDC allowance of the Aave pool: ${msg(r)}`);
      }
      throw e;
    }
    insertEntry(db, {
      env,
      kind: "transfer",
      chain: "base",
      asset: "USDC",
      amount: formatUsdc(-amount),
      usdValue: -Number(amount) / 1e6,
      counterparty: AAVE_POOL,
      txId: hash,
      explorerUrl: basescanTx(hash),
      decisionId,
      note: `Aave v3 supply ${formatUsdc(amount)} USDC`,
    });
    log(`supplied ${formatUsdc(amount)} USDC to Aave: ${hash}`);
    return `supplied ${formatUsdc(amount)} USDC to Aave v3, tx ${hash}`;
  }

  /** USDC the wallet received in the tx: Transfer logs to the wallet; balance delta when the receipt has none. */
  async function received(logs: Log[], before: bigint): Promise<bigint> {
    const transfers = parseEventLogs({ abi: erc20Abi, eventName: "Transfer", logs }).filter(
      (l) => getAddress(l.address) === getAddress(BASE_USDC) && getAddress(l.args.to) === getAddress(wallet.address),
    );
    if (transfers.length > 0) return transfers.reduce((s, l) => s + l.args.value, 0n);
    return (await usdcBalance()) - before;
  }

  async function withdraw(usd: number | "all", o: { decisionId?: number; auto?: boolean } = {}): Promise<string> {
    const requested = usd === "all" ? maxUint256 : BigInt(Math.round(usd * 1e6));
    if (requested <= 0n) throw new Error("amount rounds to 0");
    const ethUsd = await preflight();
    const { aTokenAtomic: b } = await readAavePosition(pc, wallet.address);
    if (b <= 0n) throw new Error("nothing supplied to Aave");
    const full = requested >= b;
    const before = await usdcBalance();
    const { hash, logs } = await send(
      { address: AAVE_POOL, functionName: "withdraw", args: [BASE_USDC, full ? maxUint256 : requested, wallet.address] },
      ethUsd,
      o.decisionId,
    );
    const w = await received(logs, before);
    if (w <= 0n) throw new Error(`withdraw tx ${hash} delivered ${formatUsdc(w)} USDC`);

    // Principal <= 0 with an aToken balance means the books lost the supplies (ephemeral DB): all of w is principal,
    // booked as an unknown-principal transfer that aavePrincipalUsd skips, so the books stay at 0 principal.
    const booked = BigInt(Math.round(aavePrincipalUsd(db, env) * 1e6));
    const p = booked < b ? booked : b;
    const unknown = p <= 0n;
    let share: bigint;
    if (unknown) share = w;
    else if (full) share = p;
    else {
      share = (p * w) / b;
      if (share > w) share = w;
    }
    const interest = w > share ? w - share : 0n;
    const note = `${o.auto ? "auto-withdraw" : "Aave v3 withdraw"} ${formatUsdc(w)} USDC`;
    const row = (kind: "transfer" | "yield", atomic: bigint, what: string) =>
      insertEntry(db, {
        env,
        kind,
        chain: "base",
        asset: "USDC",
        amount: formatUsdc(atomic),
        usdValue: Number(atomic) / 1e6,
        counterparty: AAVE_POOL,
        txId: hash,
        explorerUrl: basescanTx(hash),
        decisionId: o.decisionId,
        note: `${note}: ${what}`,
      });
    if (share !== 0n) row("transfer", share, unknown ? `principal ${AAVE_UNKNOWN_PRINCIPAL}` : "principal");
    if (interest > 0n) row("yield", interest, "interest");
    log(`withdrew ${formatUsdc(w)} USDC from Aave (principal ${formatUsdc(share)}, interest ${formatUsdc(interest)}): ${hash}`);
    return `withdrew ${formatUsdc(w)} USDC from Aave v3 (interest ${formatUsdc(interest)}), tx ${hash}`;
  }

  return {
    supply: (usd, decisionId) => serial(() => supply(usd, decisionId)),
    withdraw: (usd, o) => serial(() => withdraw(usd, o)),
  };
}
