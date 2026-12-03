import { reclassifyOwnerPayments } from "../src/db/capital.js";
import { openDb } from "../src/db/index.js";

const owners = (process.env.OWNER_ADDRESSES ?? "").split(",").map((a) => a.trim()).filter(Boolean);
if (owners.length === 0) throw new Error("OWNER_ADDRESSES is empty");
const db = openDb(process.env.DB_PATH || "data/rhizo.db");
console.log(`reclassified ${reclassifyOwnerPayments(db, owners)} row(s) to owner_revenue`);
