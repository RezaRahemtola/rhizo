import { loadConfig } from "./config.js";
import { createApp } from "./gateway/app.js";
import { callUpstream } from "./gateway/upstream.js";
import { buildPaymentMiddleware } from "./gateway/x402.js";

const cfg = loadConfig(process.env);
const app = createApp({
  cfg,
  upstream: (model, body, opts) => callUpstream(cfg, model, body, opts),
  payment: buildPaymentMiddleware(cfg),
  onSettled: (e) => {
    console.log(
      `[settled] ${e.network} request=${e.requestId} payer=${e.payer} tx=${e.txId} amount=${e.amountAtomic}`,
    );
  },
});

app.listen(cfg.port, () => {
  console.log(`rhizo listening on :${cfg.port}`);
});
