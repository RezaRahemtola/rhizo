import type { Config, Env } from "../config.js";
import type { Db } from "../db/index.js";
import type { BaseBalanceReader } from "../base/balance.js";
import type { GasSource } from "../dashboard/gas.js";
import { hederaClient } from "../hcs/client.js";
import { baseAccount } from "../base/wallet.js";
import { AAVE_GAS, baseTxUsd, readAavePosition, readEthUsd } from "../base/aave.js";
import { createAaveExecutor } from "../base/aave-exec.js";
import { createEthSwapExecutor, ETH_SWAP_GAS } from "../base/eth-swap.js";
import { createBaseNonces, createBaseTxQueue } from "../base/tx-queue.js";
import { createBaseUpkeep, type BaseUpkeep, type BaseUpkeepDeps } from "../base/upkeep.js";
import { baseOutflowPerDayUsd, lastAutoEthTopUpAt } from "../db/defi.js";
import { paidFetch, type PaidFetch } from "../base/x402client.js";
import { USDC_ATOMIC_PER_USD, readCompute } from "../compute/aleph.js";
import { executeCreditBuy } from "../tee/credits.js";
import { baseBridgeLiquidity, quoteBridgeFeeTinybar } from "../treasury/bridge.js";
import { createChainlinkReader, hederaEvmClient } from "../treasury/chainlink.js";
import { lastGasUsed } from "../db/gas.js";
import { USDC_ID } from "../gateway/x402.js";
import {
  MIRROR_BASE,
  readAccount,
  readContractGasPriceTinybar,
  readLastFeeHbar,
  readLastReward,
  readNodes,
  readStakeChangeFeeHbar,
  readStakeNetwork,
} from "../treasury/mirror.js";
import { estimateSwapGas, readPool, SAUCER } from "../treasury/saucerswap.js";
import { readLpPosition, readPair } from "../treasury/saucerswap-v1.js";
import { toolsFor } from "./actions.js";
import { estimateActionFees, type FeeAction, type FeeDeps } from "./fees.js";
import { DEFAULT_LIMITS, type Limits } from "./guards.js";
import { gatewayInference } from "./inference.js";
import { decide, decideWithEscalation, decideWithFallback, type CompleteFn } from "./llm.js";
import type { LoopDeps } from "./loop.js";
import { observe, type ObserveDeps } from "./observe.js";
import type { AgentState } from "./state.js";
import { createTreasuryExecutor, runBaseDefi, sdkOps, type BaseDefi, type Executor } from "./tools.js";
import { log } from "../log.js";

/**
 * `baseDefi` is set where the agent runs Aave and the ETH swap (mainnet and the TEE); `upkeep` there too when the
 * runtime reads the Base balance. The upkeep moves funds through `baseDefi`, never through executors of its own.
 */
export type AgentRuntime = { deps: LoopDeps; observe: () => Promise<AgentState>; close: () => void; baseDefi?: BaseDefi; upkeep?: BaseUpkeep };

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

type UpkeepReads = Pick<BaseUpkeepDeps, "readATokenUsd" | "ethUsd" | "gasUsd">;

/**
 * Aave and ETH swap executors on the agent's Base wallet, sharing one tx queue; the observe reader of their position,
 * gas price and ETH/USD; and the chain reads of the Base upkeep.
 */
export function buildBaseDefi(
  cfg: Config,
  db: Db,
  env: Env,
  limits: Limits,
): { baseDefi: BaseDefi; readBaseDefi: NonNullable<ObserveDeps["readBaseDefi"]>; upkeepReads: UpkeepReads } {
  const wallet = baseAccount(cfg);
  const pc = wallet.publicClient;
  const ethUsd = cachedAsync(() => readEthUsd(pc), 60_000);
  const queue = createBaseTxQueue();
  const nonces = createBaseNonces(() => pc.getTransactionCount({ address: wallet.address, blockTag: "pending" }));
  const baseDefi: BaseDefi = {
    aave: createAaveExecutor({ db, env, wallet, limits, ethUsd, queue, nonces }),
    ethSwap: createEthSwapExecutor({ db, env, wallet, limits, ethUsd, queue, nonces }),
  };
  const readBaseDefi = async () => {
    const [position, gasPriceWei, price] = await Promise.all([readAavePosition(pc, wallet.address), pc.getGasPrice(), ethUsd()]);
    return { position, gasPriceWei, ethUsd: price };
  };
  const upkeepReads: UpkeepReads = {
    readATokenUsd: async () => Number((await readAavePosition(pc, wallet.address)).aTokenAtomic) / 1e6,
    ethUsd,
    gasUsd: async () => {
      const [gasPriceWei, price] = await Promise.all([pc.getGasPrice(), ethUsd()]);
      return {
        withdraw: baseTxUsd(AAVE_GAS.withdraw, gasPriceWei, price),
        swap: baseTxUsd(ETH_SWAP_GAS.approve, gasPriceWei, price) + baseTxUsd(ETH_SWAP_GAS.swap, gasPriceWei, price),
      };
    },
  };
  return { baseDefi, readBaseDefi, upkeepReads };
}

/** Base upkeep of a runtime: wallet from its Base balance reader (stale counts as unknown), funds moved by its baseDefi. */
export function runtimeUpkeep(d: {
  db: Db;
  env: Env;
  limits: Limits;
  baseDefi: BaseDefi;
  baseBalance: BaseBalanceReader;
  reads: UpkeepReads;
  log?: (line: string) => void;
}): BaseUpkeep {
  const num = (v: string | null) => (v == null ? null : Number(v));
  return createBaseUpkeep({
    ...d.reads,
    readWallet: async () => {
      const b = await d.baseBalance.get();
      return d.baseBalance.stale?.() ? { usdc: null, eth: null } : { usdc: num(b.usdc), eth: num(b.eth) };
    },
    spendPerDayUsd: () => baseOutflowPerDayUsd(d.db, d.env, Date.now()),
    lastTopUpAt: () => lastAutoEthTopUpAt(d.db, d.env),
    withdraw: (usd) => d.baseDefi.aave.withdraw(usd, { auto: true }),
    buyEth: (usd) => d.baseDefi.ethSwap.swap(usd, { auto: true }),
    afterChange: () => d.baseBalance.invalidate?.(),
    limits: d.limits,
    log: d.log,
  });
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

/**
 * Refuses a paid escalation whose payment ceiling would take Base USDC below `limits.minBaseUsdcAfterBuy`; an unknown or
 * stale balance refuses too. Without a balance reader there is no check.
 */
export function escalationReserve(baseBalance: BaseBalanceReader | undefined, limits: Limits): ((ceilingAtomic: bigint) => Promise<void>) | undefined {
  if (!baseBalance) return undefined;
  return async (ceilingAtomic) => {
    const b = await baseBalance.get();
    const usdc = b.usdc == null || baseBalance.stale?.() ? null : Number(b.usdc);
    if (usdc == null || !Number.isFinite(usdc)) throw new Error("Base USDC balance unknown, the paid escalation is skipped");
    const cap = Number(ceilingAtomic) / USDC_ATOMIC_PER_USD;
    if (Math.round(usdc * USDC_ATOMIC_PER_USD) - Number(ceilingAtomic) < Math.round(limits.minBaseUsdcAfterBuy * USDC_ATOMIC_PER_USD)) {
      throw new Error(
        `Base USDC ${usdc.toFixed(6)} minus the escalation cap ${cap.toFixed(6)} would leave less than the $${limits.minBaseUsdcAfterBuy} reserve, the paid escalation is skipped`,
      );
    }
  };
}

export type RuntimeOpts = {
  publish: (decisionId: number) => Promise<number>;
  gas?: GasSource;
  baseBalance?: BaseBalanceReader;
  limits?: Limits;
  dryRun?: boolean;
  /** Paid fetch for one credit buy, refusing any requirement above `maxAtomic`; paidFetch(cfg) by default. */
  creditsFetch?: (maxAtomic: bigint) => PaidFetch;
  /** Replaces the executors of buildBaseDefi; its observe reader stays. */
  baseDefi?: BaseDefi;
};

/** Wires the treasury agent of one network; the agent's Base wallet pays the escalated reasoning on mainnet and in the TEE. */
export function createAgentRuntime(cfg: Config, db: Db, env: Env, opts: RuntimeOpts): AgentRuntime {
  if (cfg.tee) return teeRuntime(cfg, db, opts);
  return env === "mainnet" ? mainnetRuntime(cfg, db, opts) : testnetRuntime(cfg, db, opts);
}

/**
 * TEE beta on mainnet: staking, compute credits, Aave and the Base ETH swap; no Hedera swaps, bridge or LP. Free first pass,
 * escalating to AGENT_ESCALATION_MODEL paid from the enclave's own Base wallet (cfg.agentKey is the enclave key).
 */
function teeRuntime(cfg: Config, db: Db, opts: RuntimeOpts): AgentRuntime {
  const env = "mainnet" as const;
  const account = cfg.hedera.mainnet?.account;
  if (!account) throw new Error("the agent needs HEDERA_MAINNET_ACCOUNT");
  const tee = cfg.tee!;
  const limits = opts.limits ?? DEFAULT_LIMITS;
  const chainlink = createChainlinkReader(hederaEvmClient());
  const built = buildBaseDefi(cfg, db, env, limits);
  const baseDefi = opts.baseDefi ?? built.baseDefi;
  const observeFn = () =>
    observe({
      db,
      env,
      account,
      readAccount: () => readAccount(account, SAUCER.usdc),
      readNodes: () => readNodes(),
      readStakeNetwork: () => readStakeNetwork(),
      readLastReward: () => readLastReward(account),
      readStakeChangeFee: () => readStakeChangeFeeHbar(account),
      chainlink,
      readBase: opts.baseBalance ? () => opts.baseBalance!.get() : undefined,
      readBaseDefi: built.readBaseDefi,
      readCompute: () => readCompute(tee.alephOwner, tee.alephApiBase),
      gasUsd24h: () => gasUsdSince(opts.gas, Date.now() - 24 * 3600_000),
    });
  const creditsFetch = opts.creditsFetch ?? ((maxAtomic: bigint) => paidFetch(cfg, { maxAtomic }));
  const completions = new Map<string, CompleteFn>();
  const freeComplete = (model: string): CompleteFn => (body) => {
    let c = completions.get(model);
    if (!c) completions.set(model, (c = gatewayInference(cfg, model, { freeOnly: true })));
    return c(body);
  };
  let second: CompleteFn | undefined;
  const client = hederaClient(env, account, cfg.agentKey);
  const ops = sdkOps(client, account);
  const execute: Executor = async (a, ctx) => {
    if (a.type === "hold") return "held";
    if (a.type === "buy_compute_credits") {
      const out = await executeCreditBuy(a, {
        db,
        env,
        paidFetch: creditsFetch(BigInt(Math.round(a.usd * USDC_ATOMIC_PER_USD))),
        url: tee.creditsUrl,
        owner: tee.alephOwner,
        decisionId: ctx.decisionId,
      });
      log.info(`[agent] ${out} (tee)`);
      return out;
    }
    const defi = runBaseDefi(a, baseDefi, ctx.decisionId);
    if (defi) return defi;
    if (a.type !== "stake_hbar") throw new Error(`${a.type} is not available in the TEE`);
    const txId = await ops.stake(a.nodeId);
    log.info(`[agent] staked ${account} to node ${a.nodeId} (tee): ${txId}`);
    return `staked to node ${a.nodeId}, tx ${txId}`;
  };
  const deps: LoopDeps = {
    db,
    env,
    tee: true,
    observe: observeFn,
    decide: (input) =>
      decideWithEscalation(input, {
        firstModel: cfg.agentModel,
        secondModel: cfg.agentEscalationModel,
        first: (i) => decideWithFallback(i, cfg.agentModels, (model, j) => decide(j, { complete: freeComplete(model), model, db, env })),
        second: (i) =>
          decide(i, {
            complete: (body) => (second ??= gatewayInference(cfg, cfg.agentEscalationModel, { beforePay: escalationReserve(opts.baseBalance, limits) }))(body),
            model: cfg.agentEscalationModel,
            db,
            env,
            maxTokens: 4096,
          }),
      }),
    publish: opts.publish,
    execute,
    dryRun: opts.dryRun ?? cfg.agent.dryRun,
    limits,
    tools: toolsFor("tee"),
    maxSteps: cfg.agent.maxSteps,
  };
  const upkeep = opts.baseBalance && runtimeUpkeep({ db, env, limits, baseDefi, baseBalance: opts.baseBalance, reads: built.upkeepReads });
  return { deps, observe: observeFn, close: () => client.close(), baseDefi, upkeep };
}

/**
 * Staking only: no SaucerSwap, bridge or Base. Reasoning uses the free AGENT_MODEL alone; a failed call becomes a
 * hold through the loop. HBAR/USD comes from the mainnet Chainlink feed.
 */
function testnetRuntime(cfg: Config, db: Db, opts: RuntimeOpts): AgentRuntime {
  const env = "testnet" as const;
  const account = cfg.hedera.testnet?.account;
  if (!account) throw new Error("the testnet agent needs HEDERA_TESTNET_ACCOUNT");
  const limits = opts.limits ?? DEFAULT_LIMITS;
  const mirror = { mirrorBase: MIRROR_BASE[env] };
  const chainlink = createChainlinkReader(hederaEvmClient());
  const observeFn = () =>
    observe({
      db,
      env,
      account,
      readAccount: () => readAccount(account, USDC_ID[env], mirror),
      readNodes: () => readNodes(mirror),
      readStakeNetwork: () => readStakeNetwork(mirror),
      readLastReward: () => readLastReward(account, mirror),
      readStakeChangeFee: () => readStakeChangeFeeHbar(account, mirror),
      chainlink,
      gasUsd24h: () => gasUsdSince(opts.gas, Date.now() - 24 * 3600_000),
    });
  const completions = new Map<string, CompleteFn>();
  const freeComplete = (model: string, opts?: Parameters<typeof gatewayInference>[2]): CompleteFn => (body) => {
    let c = completions.get(model);
    if (!c) completions.set(model, (c = gatewayInference(cfg, model, opts)));
    return c(body);
  };
  const client = hederaClient(env, account, cfg.agentKey);
  const ops = sdkOps(client, account);
  const execute: Executor = async (a) => {
    if (a.type === "hold") return "held";
    if (a.type !== "stake_hbar") throw new Error(`${a.type} is not available on testnet`);
    const txId = await ops.stake(a.nodeId);
    log.info(`[agent] staked ${account} to node ${a.nodeId} (testnet): ${txId}`);
    return `staked to node ${a.nodeId}, tx ${txId}`;
  };
  const deps: LoopDeps = {
    db,
    env,
    observe: observeFn,
    decide: (input) =>
      decideWithFallback(input, cfg.agentModels, (model, i) =>
        decide(i, { complete: freeComplete(model, { freeOnly: true }), model, db, env }),
      ),
    publish: opts.publish,
    execute,
    dryRun: opts.dryRun ?? cfg.agent.dryRun,
    limits,
    tools: toolsFor(env),
    maxSteps: cfg.agent.maxSteps,
  };
  return { deps, observe: observeFn, close: () => client.close() };
}

function mainnetRuntime(cfg: Config, db: Db, opts: RuntimeOpts): AgentRuntime {
  const env = "mainnet" as const;
  const account = cfg.hedera.mainnet?.account;
  if (!account) throw new Error("the agent needs HEDERA_MAINNET_ACCOUNT");
  const limits = opts.limits ?? DEFAULT_LIMITS;
  const evm = hederaEvmClient();
  const chainlink = createChainlinkReader(evm);
  const bridgeCache = {};
  const fees = feeDeps(db, account, cachedAsync(() => readAccount(account, SAUCER.usdc), 60_000));
  const built = buildBaseDefi(cfg, db, env, limits);
  const baseDefi = opts.baseDefi ?? built.baseDefi;
  const observeFn = () =>
    observe({
      db,
      env,
      account,
      readAccount: () => readAccount(account, SAUCER.usdc),
      readNodes: () => readNodes(),
      readStakeNetwork: () => readStakeNetwork(),
      readLastReward: () => readLastReward(account),
      readStakeChangeFee: () => readStakeChangeFeeHbar(account),
      readPool: () => readPool(),
      chainlink,
      readBase: opts.baseBalance ? () => opts.baseBalance!.get() : undefined,
      readBaseDefi: built.readBaseDefi,
      readLp: async () => {
        const [pair, position] = await Promise.all([readPair(env), readLpPosition(env, account)]);
        return { pair, position };
      },
      quoteBridgeFee: (amount, receiver) => quoteBridgeFeeTinybar(evm, amount, receiver),
      gasUsd24h: () => gasUsdSince(opts.gas, Date.now() - 24 * 3600_000),
      estimateFees: () => estimateActionFees(fees),
      bridgeCache,
    });
  // Resolved on first use, so a bad AGENT_MODEL or AGENT_ESCALATION_MODEL fails the cycle rather than the server boot.
  const completions = new Map<string, CompleteFn>();
  const freeComplete = (model: string, opts?: Parameters<typeof gatewayInference>[2]): CompleteFn => (body) => {
    let c = completions.get(model);
    if (!c) completions.set(model, (c = gatewayInference(cfg, model, opts)));
    return c(body);
  };
  let second: CompleteFn | undefined;
  const client = hederaClient(env, account, cfg.agentKey);
  const base = baseAccount(cfg);
  const execute = createTreasuryExecutor({
    db,
    env,
    ops: sdkOps(client, account),
    account,
    chainlink,
    limits,
    baseReceiver: base.address,
    quoteBridgeFee: (amount, receiver) => quoteBridgeFeeTinybar(evm, amount, receiver),
    bridgeLiquidity: () => baseBridgeLiquidity(base.publicClient),
    baseDefi,
  });
  const deps: LoopDeps = {
    db,
    env,
    observe: observeFn,
    decide: (input) =>
      decideWithEscalation(input, {
        firstModel: cfg.agentModel,
        secondModel: cfg.agentEscalationModel,
        first: (i) => decideWithFallback(i, cfg.agentModels, (model, j) => decide(j, { complete: freeComplete(model), model, db, env })),
        // Reasoning models spend part of max_tokens thinking before the tool calls.
        second: (i) =>
          decide(i, {
            complete: (body) => (second ??= gatewayInference(cfg, cfg.agentEscalationModel, { beforePay: escalationReserve(opts.baseBalance, limits) }))(body),
            model: cfg.agentEscalationModel,
            db,
            env,
            maxTokens: 4096,
          }),
      }),
    publish: opts.publish,
    execute,
    dryRun: opts.dryRun ?? cfg.agent.dryRun,
    limits,
    maxSteps: cfg.agent.maxSteps,
  };
  const upkeep = opts.baseBalance && runtimeUpkeep({ db, env, limits, baseDefi, baseBalance: opts.baseBalance, reads: built.upkeepReads });
  return { deps, observe: observeFn, close: () => client.close(), baseDefi, upkeep };
}
