import { loadConfig } from "../src/config.js";
import { reclassifyOwnerPayments } from "../src/db/capital.js";
import { openDb } from "../src/db/index.js";

const cfg = loadConfig(process.env);
if (cfg.ownerAddresses.length === 0) throw new Error("OWNER_ADDRESSES is empty");
const db = openDb(cfg.dbPath);
console.log(`reclassified ${reclassifyOwnerPayments(db, cfg.ownerAddresses)} revenue row(s) to capital_in`);
