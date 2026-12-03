import { loadConfig } from "./config.js";
import { openDb } from "./db/index.js";
import { reclassifyOwnerPayments, settlementEntry } from "./db/capital.js";
import { formatUsdc, insertEntry } from "./db/ledger.js";
import { insertRequest, updateRequest } from "./db/requests.js";
import { hashscanTx } from "./explorer.js";
import { createHederaSubmit } from "./hcs/client.js";
import { startPublisher } from "./hcs/publisher.js";
import { createApp } from "./gateway/app.js";
import { callUpstream } from "./gateway/upstream.js";
import { buildPaymentMiddleware } from "./gateway/x402.js";

const cfg = loadConfig(process.env);
const db = openDb(cfg.dbPath);
if (cfg.ownerAddresses.length > 0) {
  const n = reclassifyOwnerPayments(db, cfg.ownerAddresses);
  if (n > 0) console.log(`[owner] reclassified ${n} owner payment(s) to owner_revenue`);
}
const payment = await buildPaymentMiddleware(cfg);
const app = createApp({
  cfg,
  db,
  upstream: (model, body, opts) => callUpstream(cfg, model, body, opts),
  payment,
  requests: {
    start: (r) =>
      insertRequest(db, { id: r.id, env: r.env, model: r.model, provider: r.provider, price: formatUsdc(r.priceAtomic) }),
    finish: (id, r) => updateRequest(db, id, r),
  },
  // Must stay synchronous: app.ts guards it with a try/catch that an async handler would escape.
  onSettled: (e) => {
    insertEntry(
      db,
      settlementEntry(
        {
          env: e.network,
          amount: formatUsdc(e.amountAtomic),
          payer: e.payer,
          txId: e.txId,
          explorerUrl: hashscanTx(e.network, e.txId),
          requestId: e.requestId,
        },
        cfg.ownerAddresses,
      ),
    );
    updateRequest(db, e.requestId, { payer: e.payer, settleTx: e.txId });
    console.log(
      `[settled] ${e.network} request=${e.requestId} payer=${e.payer} tx=${e.txId} amount=${e.amountAtomic}`,
    );
  },
});

const hedera = cfg.hcs.testnet || cfg.hcs.mainnet ? createHederaSubmit(cfg) : undefined;
const stopPublisher = hedera
  ? startPublisher({ db, submit: hedera.submit, topics: cfg.hcs, intervalMs: 5000 })
  : undefined;
const shutdown = () => {
  payment.stop();
  stopPublisher?.();
  hedera?.close();
  process.exit(0);
};
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);

app.listen(cfg.port, () => {
  console.log(`rhizo listening on :${cfg.port}`);
});
