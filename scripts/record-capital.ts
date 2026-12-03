import { parseArgs } from "node:util";
import type { Env } from "../src/config.js";
import { openDb } from "../src/db/index.js";
import { insertEntry } from "../src/db/ledger.js";
import { basescanTx, hashscanTx, hyperliquidTx } from "../src/explorer.js";

const { values: a } = parseArgs({
  options: {
    env: { type: "string" },
    chain: { type: "string" },
    asset: { type: "string" },
    amount: { type: "string" },
    tx: { type: "string" },
    note: { type: "string" },
    direction: { type: "string" },
  },
});

if (a.env !== "testnet" && a.env !== "mainnet") throw new Error("--env must be testnet or mainnet");
if (a.direction !== "in" && a.direction !== "out") throw new Error("--direction must be in or out");
if (a.chain !== "hedera" && a.chain !== "base" && a.chain !== "hyperliquid") {
  throw new Error("--chain must be hedera, base or hyperliquid");
}
if (!a.asset) throw new Error("--asset is required");
if (!["USDC", "USDT", "USD"].includes(a.asset)) throw new Error("--asset must be a USD stablecoin (USDC, USDT, USD)");
if (!a.amount || !/^\d+(\.\d+)?$/.test(a.amount) || Number(a.amount) <= 0) {
  throw new Error("--amount must be a positive decimal");
}

const env: Env = a.env;
const explorerUrl = (() => {
  if (!a.tx) return undefined;
  if (a.chain === "hedera") return hashscanTx(env, a.tx);
  if (a.chain === "base") return basescanTx(a.tx);
  if (a.chain === "hyperliquid") return hyperliquidTx(a.tx);
  return undefined;
})();

const signed = a.direction === "in" ? a.amount : `-${a.amount}`;
const db = openDb(process.env.DB_PATH || "data/rhizo.db");
if (a.tx) {
  const dup = db
    .prepare(`SELECT id FROM ledger_entries WHERE env = ? AND tx_id = ? AND kind IN ('capital_in', 'capital_out')`)
    .get(env, a.tx);
  if (dup) throw new Error(`a capital row for tx ${a.tx} already exists`);
}
const id = insertEntry(db, {
  env,
  kind: a.direction === "in" ? "capital_in" : "capital_out",
  chain: a.chain,
  asset: a.asset,
  amount: signed,
  // Stablecoins are valued 1:1.
  usdValue: Number(signed),
  txId: a.tx,
  explorerUrl,
  linkStatus: explorerUrl ? "linked" : "pending",
  note: a.note,
});
console.log(`recorded ledger row ${id}: ${a.direction === "in" ? "capital_in" : "capital_out"} ${signed} ${a.asset} on ${a.chain} (${env})`);
