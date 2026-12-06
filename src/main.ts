import { loadConfig } from "./config.js";
import { openDb } from "./db/index.js";
import { executedStakeTxs } from "./db/decisions.js";
import { isOwner, reclassifyOwnerPayments } from "./db/capital.js";
import { backfillCapitalRows } from "./db/capital-backfill.js";
import { recordCapitalEntries } from "./db/capital-entries.js";
import { startCapitalDetector } from "./dashboard/capital-detect.js";
import { formatUsdc } from "./db/ledger.js";
import { beginSale, finalizeSale, markPendingSalesOwed, recordFlatSale, recordUpstreamLoss } from "./db/sales.js";
import { insertRequest, updateRequest } from "./db/requests.js";
import { baseAccount } from "./base/wallet.js";
import { createBaseBalanceReader } from "./base/balance.js";
import { startUpstreamLinker } from "./base/upstream-linker.js";
import { createGasTracker, type GasByEnv } from "./dashboard/gas.js";
import { ownerTxIds } from "./dashboard/owner-gas.js";
import { createHederaSubmit } from "./hcs/client.js";
import { publishDecisionNow, startPublisher } from "./hcs/publisher.js";
import { createAgentRuntime } from "./agent/runtime.js";
import { startBaseUpkeeps } from "./base/upkeep.js";
import { startLoop } from "./agent/loop.js";
import { cachedTreasury, treasuryRoutes } from "./dashboard/treasury.js";
import { createApp } from "./gateway/app.js";
import { startCatalogSync } from "./gateway/catalog-sync.js";
import { createQuoter } from "./gateway/quote.js";
import { createHbarRateSource } from "./gateway/hbar.js";
import { createRefundSender } from "./gateway/refunds.js";
import { callUpstream, probeUpstreamPrice } from "./gateway/upstream.js";
import { buildPaymentMiddleware } from "./gateway/x402.js";
import { log } from "./log.js";
import { handleShutdownSignals } from "./shutdown.js";


/** Placeholders for the values boot.ts only knows after funding; format-valid so loadConfig checks everything else. */
const PREFLIGHT_ENV = {
  TEE_MODE: "true",
  AGENT_PRIVATE_KEY: `0x${"11".repeat(32)}`,
  HEDERA_MAINNET_ACCOUNT: "0.0.1",
  HCS_MAINNET_LEDGER_TOPIC: "0.0.2",
  HCS_MAINNET_DECISIONS_TOPIC: "0.0.3",
};

/** Dry init for the enclave: the module graph is loaded by importing this file; config and DB are checked, nothing starts. */
export async function preflight(env: NodeJS.ProcessEnv): Promise<void> {
  const cfg = loadConfig({ ...env, ...PREFLIGHT_ENV });
  openDb(cfg.dbPath).close();
}

/** Starts the server, loops and publishers; resolves once they are started. */
export async function start(env: NodeJS.ProcessEnv): Promise<void> {
  const cfg = loadConfig(env);
  const db = openDb(cfg.dbPath);
  if (cfg.ownerAddresses.length > 0) {
    const n = reclassifyOwnerPayments(db, cfg.ownerAddresses);
    if (n > 0) log.info(`[owner] reclassified ${n} owner payment(s) to owner_revenue`);
  }
  recordCapitalEntries(db, cfg.capitalEntries);
  void backfillCapitalRows({ db, baseRpcUrl: cfg.baseRpcUrl }).catch(() => {});
  // Nothing is in flight at boot: any pending sale was cut off by a crash or restart.
  for (const s of markPendingSalesOwed(db)) {
    log.error(
      `[sale] INTERRUPTED sale id=${s.id} ${s.env} customer tx ${s.txId} payer ${s.payer} paid ${s.amount} ${s.asset} at ${s.ts}: marked refund_owed, cost unknown. Check the agent account for a refund to ${s.payer} after ${s.ts} before paying it.`,
    );
  }
  const quote = createQuoter({ probe: (model, body) => probeUpstreamPrice(cfg, model, body) });
  const stopCatalogSync = cfg.hedera.mainnet && cfg.enabledNetworks.includes("mainnet") ? startCatalogSync(cfg) : undefined;
  const refunds = createRefundSender(cfg);
  const gas: GasByEnv = {};
  for (const env of cfg.enabledNetworks) {
    const account = cfg.hedera[env]?.account;
    if (!account) continue;
    const tracker = createGasTracker({ account, network: env, ledgerTopic: cfg.hcs[env]?.ledgerTopic, decisionsTopic: cfg.hcs[env]?.decisionsTopic, stakeTxs: () => executedStakeTxs(db, env), ownerTxs: () => ownerTxIds(db, env) });
    gas[env] = tracker;
    void tracker.refresh();
  }
  const baseWallet = cfg.enabledNetworks.includes("mainnet") ? baseAccount(cfg) : undefined;
  const baseBalance = baseWallet && createBaseBalanceReader({ address: baseWallet.address, publicClient: baseWallet.publicClient });
  const payment = await buildPaymentMiddleware(cfg, {}, quote, createHbarRateSource());
  // Set once the mainnet runtime's Base upkeep starts; the app is built before the runtimes.
  let topUpBase: ((o: { needUsd: number }) => Promise<unknown>) | undefined;
  const app = createApp({
    cfg,
    db,
    gas,
    baseBalance,
    topUpBase: baseBalance && ((o) => topUpBase?.(o) ?? Promise.resolve()),
    upstream: (model, body, opts) => callUpstream(cfg, model, body, opts),
    payment,
    quote,
    sales: {
      begin: (sale) => beginSale(db, { ...sale, owner: isOwner(cfg.ownerAddresses, sale.payer) }),
      finalize: (id, f) => {
        finalizeSale(db, id, f);
        (f.owed ? log.error : log.info)(
          `[sale] id=${id} upstream=${f.upstreamCostAtomic} (${f.upstreamTx ?? "computed"}) refund=${f.refundAtomic} tx=${f.refundTx ?? "none"}${f.owed ? " OWED" : ""}`,
        );
      },
    },
    sendRefund: refunds.send,
    requests: {
      start: (r) =>
        insertRequest(db, { id: r.id, env: r.env, model: r.model, provider: r.provider, price: formatUsdc(r.priceAtomic) }),
      finish: (id, r) => updateRequest(db, id, r),
    },
    onCreditLoss: (e) => {
      recordUpstreamLoss(db, e);
    },
    // Must stay synchronous: app.ts guards it with a try/catch that an async handler would escape.
    onSettled: (e) => {
      recordFlatSale(db, {
        env: e.network,
        payer: e.payer,
        paidAtomic: e.amountAtomic,
        ...(e.asset === "HBAR" ? { asset: "HBAR" as const, paidNativeAtomic: e.nativeAtomic } : {}),
        customerTx: e.txId,
        requestId: e.requestId,
        model: e.model,
        provider: e.provider,
        ...(e.note ? { note: e.note } : {}),
        owner: isOwner(cfg.ownerAddresses, e.payer),
      }, e.upstream);
      updateRequest(db, e.requestId, { payer: e.payer, settleTx: e.txId });
      log.info(`[settled] ${e.network} request=${e.requestId} payer=${e.payer} tx=${e.txId} amount=${e.nativeAtomic} ${e.asset}`);
    },
  });

  const hedera = cfg.hcs.testnet || cfg.hcs.mainnet ? createHederaSubmit(cfg) : undefined;
  const stopPublisher = hedera
    ? startPublisher({ db, submit: hedera.submit, topics: cfg.hcs, intervalMs: 5000 })
    : undefined;
  // Every enabled network with an account gets a runtime for the treasury page; the loop runs only where AGENT_NETWORKS says.
  const agentRuntimes = cfg.enabledNetworks.flatMap((env) =>
    cfg.hedera[env] ? [{ env, runtime: createAgentRuntime(cfg, db, env, { publish: publishDecisionNow, gas: gas[env], baseBalance }) }] : [],
  );
  app.use("/api", treasuryRoutes(cfg, db, Object.fromEntries(agentRuntimes.map(({ env, runtime }) => [env, cachedTreasury(runtime.observe)]))));
  const agentStops = cfg.agent.enabled
    ? agentRuntimes
        .filter(({ env }) => cfg.agent.networks.includes(env))
        .map(({ env, runtime }) => {
          const stop = startLoop(runtime.deps, cfg.agent.intervalMs);
          const reasoning = cfg.tee
            ? `free models ${cfg.agentModels.join(", ")} escalating to ${cfg.agentEscalationModel}, no Hedera swaps, bridge or LP`
            : env === "mainnet"
              ? `model ${cfg.agentModel} escalating to ${cfg.agentEscalationModel}`
              : `model ${cfg.agentModel}, staking only`;
          log.info(`[agent] ${env} loop started every ${cfg.agent.intervalMs / 60_000} min, ${reasoning}, ${cfg.agent.dryRun ? "dry run" : "LIVE"}`);
          return stop;
        })
    : [];
  const upkeeps = startBaseUpkeeps(agentRuntimes, { dryRun: cfg.agent.dryRun });
  topUpBase = upkeeps.tick;
  const stopCapitalDetector = startCapitalDetector({ db, cfg, base: baseWallet && { publicClient: baseWallet.publicClient, address: baseWallet.address } });
  const stopUpstreamLinker = baseWallet && startUpstreamLinker({ db, publicClient: baseWallet.publicClient, address: baseWallet.address });
  const shutdown = () => {
    for (const stop of agentStops) stop();
    upkeeps.stop();
    for (const { runtime } of agentRuntimes) runtime.close();
    stopCapitalDetector();
    stopUpstreamLinker?.();
    payment.stop();
    stopCatalogSync?.();
    refunds.close();
    stopPublisher?.();
    hedera?.close();
  };
  handleShutdownSignals({ tee: !!cfg.tee, stop: shutdown });

  // In the enclave only the guest's attest-agent, on loopback, may reach the app.
  const onListen = (host = "") => () => log.info(`rhizo listening on ${host}:${cfg.port}`);
  if (cfg.tee) app.listen(cfg.port, "127.0.0.1", onListen("127.0.0.1"));
  else app.listen(cfg.port, onListen());
}
