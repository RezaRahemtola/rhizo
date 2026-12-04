import type { Config } from "../config.js";
import type { Db } from "../db/index.js";
import type { BaseBalanceReader } from "../base/balance.js";
import type { GasSource } from "../dashboard/gas.js";
import { hederaClient } from "../hcs/client.js";
import { baseAccount } from "../base/wallet.js";
import { baseBridgeLiquidity, quoteBridgeFeeTinybar } from "../treasury/bridge.js";
import { createChainlinkReader, hederaEvmClient } from "../treasury/chainlink.js";
import { lastGasUsed } from "../db/gas.js";
import {
  readAccount,
  readContractGasPriceTinybar,
  readLastFeeHbar,
  readLastReward,
  readNodes,
  readStakeChangeFeeHbar,
  readStakeNetwork,
} from "../treasury/mirror.js";
import { estimateSwapGas, readPool, SAUCER } from "../treasury/saucerswap.js";
import { estimateActionFees, type FeeAction, type FeeDeps } from "./fees.js";
import { DEFAULT_LIMITS, type Limits } from "./guards.js";
import { gatewayInference } from "./inference.js";
import { decide, decideWithEscalation, type CompleteFn } from "./llm.js";
import type { LoopDeps } from "./loop.js";
import { observe } from "./observe.js";
import type { AgentState } from "./state.js";
import { createTreasuryExecutor, sdkOps } from "./tools.js";

export type AgentRuntime = { deps: LoopDeps; observe: () => Promise<AgentState>; close: () => void };

/** Fees in the last 24 h from the gas tracker's per-transaction detail; null before its first read. */
export function gasUsdSince(gas: GasSource | undefined, sinceMs: number): number | null {
  const d = gas?.details?.();
  if (!d) return null;
  return Math.round(d.items.filter((i) => Date.parse(i.consensusTimestamp) >= sinceMs).reduce((s, i) => s + i.feeUsd, 0) * 1e6) / 1e6;
}

/** Caches a successful result for `ttlMs`; a failure is not cached. */
export function cachedAsync<T>(f: () => Promise<T>, ttlMs: number, now: () => number = Date.now): () => Promise<T> {
  let hit: { at: number; value: T } | undefined;
  return async () => {
    if (hit && now() - hit.at < ttlMs) return hit.value;
    const value = await f();
    hit = { at: now(), value };
    return value;
  };
}

/**
 * Fee inputs for the agent account: swaps are simulated with a 1 HBAR / up to 1 USDC reference amount (the mirror node
 * runs the USDC swap without a live allowance); the bridge reverts without one, so it uses measured or default gas.
 */
export function feeDeps(db: Db, account: string, readAcct: () => Promise<{ evmAddress: `0x${string}`; usdcAtomic: bigint }>): FeeDeps {
  return {
    gasPriceTinybar: cachedAsync(() => readContractGasPriceTinybar(), 3600_000),
    approveFeeHbar: cachedAsync(() => readLastFeeHbar(account, "CRYPTOAPPROVEALLOWANCE"), 3600_000),
    simulateGas: async (a: FeeAction) => {
      if (a === "bridge_to_base") return null;
      const acct = await readAcct();
      if (a === "swap_hbar_to_usdc") return estimateSwapGas("hbar_to_usdc", acct.evmAddress, 100_000_000n);
      const usdc = acct.usdcAtomic < 1_000_000n ? acct.usdcAtomic : 1_000_000n;
      return usdc > 0n ? estimateSwapGas("usdc_to_hbar", acct.evmAddress, usdc) : null;
    },
    measuredGas: (a) => lastGasUsed(db, a),
  };
}

/** Wires the treasury agent for Hedera mainnet; the agent's Base wallet pays its escalated reasoning. */
export function createAgentRuntime(
  cfg: Config,
  db: Db,
  opts: { publish: (decisionId: number) => Promise<number>; gas?: GasSource; baseBalance?: BaseBalanceReader; limits?: Limits; dryRun?: boolean },
): AgentRuntime {
  const account = cfg.hedera.mainnet?.account;
  if (!account) throw new Error("the agent needs HEDERA_MAINNET_ACCOUNT");
  const limits = opts.limits ?? DEFAULT_LIMITS;
  const evm = hederaEvmClient();
  const chainlink = createChainlinkReader(evm);
  const bridgeCache = {};
  const fees = feeDeps(db, account, cachedAsync(() => readAccount(account, SAUCER.usdc), 60_000));
  const observeFn = () =>
    observe({
      db,
      account,
      readAccount: () => readAccount(account, SAUCER.usdc),
      readNodes: () => readNodes(),
      readStakeNetwork: () => readStakeNetwork(),
      readLastReward: () => readLastReward(account),
      readStakeChangeFee: () => readStakeChangeFeeHbar(account),
      readPool: () => readPool(),
      chainlink,
      readBase: opts.baseBalance ? () => opts.baseBalance!.get() : undefined,
      quoteBridgeFee: (amount, receiver) => quoteBridgeFeeTinybar(evm, amount, receiver),
      gasUsd24h: () => gasUsdSince(opts.gas, Date.now() - 24 * 3600_000),
      estimateFees: () => estimateActionFees(fees),
      bridgeCache,
    });
  // Resolved on first use, so a bad AGENT_MODEL or AGENT_ESCALATION_MODEL fails the cycle rather than the server boot.
  let first: CompleteFn | undefined;
  let second: CompleteFn | undefined;
  const client = hederaClient("mainnet", account, cfg.agentKey);
  const base = baseAccount(cfg);
  const execute = createTreasuryExecutor({
    db,
    ops: sdkOps(client, account),
    account,
    chainlink,
    limits,
    baseReceiver: base.address,
    quoteBridgeFee: (amount, receiver) => quoteBridgeFeeTinybar(evm, amount, receiver),
    bridgeLiquidity: () => baseBridgeLiquidity(base.publicClient),
  });
  const deps: LoopDeps = {
    db,
    observe: observeFn,
    decide: (input) =>
      decideWithEscalation(input, {
        firstModel: cfg.agentModel,
        secondModel: cfg.agentEscalationModel,
        first: (i) => decide(i, { complete: (body) => (first ??= gatewayInference(cfg, cfg.agentModel))(body), model: cfg.agentModel, db, env: "mainnet" }),
        // Reasoning models spend part of max_tokens thinking before the tool calls.
        second: (i) =>
          decide(i, {
            complete: (body) => (second ??= gatewayInference(cfg, cfg.agentEscalationModel))(body),
            model: cfg.agentEscalationModel,
            db,
            env: "mainnet",
            maxTokens: 4096,
          }),
      }),
    publish: opts.publish,
    execute,
    dryRun: opts.dryRun ?? cfg.agent.dryRun,
    limits,
    maxSteps: cfg.agent.maxSteps,
  };
  return { deps, observe: observeFn, close: () => client.close() };
}
