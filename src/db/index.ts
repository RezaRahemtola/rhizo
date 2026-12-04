import { readFileSync } from "node:fs";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";

export type Db = Database.Database;

// schema.sql is resolved next to this module; a build step must copy it alongside the output.
const SCHEMA = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");

export function openDb(path: string): Db {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.exec(SCHEMA);
  addColumnIfMissing(db, "ledger_entries", "hcs_error", "TEXT");
  addColumnIfMissing(db, "decisions", "hcs_error", "TEXT");
  // SDK-form id of the TopicMessageSubmit transaction that published the row.
  addColumnIfMissing(db, "ledger_entries", "hcs_tx", "TEXT");
  for (const col of ["model", "escalation", "first_model", "first_reasoning"]) addColumnIfMissing(db, "decisions", col, "TEXT");
  // 1 when ts is the on-chain time of tx_id, NULL when it is the insert time.
  addColumnIfMissing(db, "ledger_entries", "ts_onchain", "INTEGER");
  // Sale rows (kind sale / owner_sale): one row per paid request, see db/sales.ts.
  for (const col of [
    "model",
    "upstream_provider",
    "upstream_cost",
    "upstream_tx",
    "upstream_explorer_url",
    "upstream_link",
    "refund_amount",
    "refund_tx",
    "refund_explorer_url",
    "margin",
    "sale_status",
    "paid_usd",
    "upstream_pay_to",
  ]) {
    addColumnIfMissing(db, "ledger_entries", col, "TEXT");
  }
  addColumnIfMissing(db, "decisions", "dry", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing(db, "decisions", "step", "INTEGER NOT NULL DEFAULT 1");
  db.exec(`CREATE INDEX IF NOT EXISTS idx_ledger_tx ON ledger_entries (tx_id)`);
  return db;
}

// Brings databases created before the column existed up to the current schema.
function addColumnIfMissing(db: Db, table: string, column: string, type: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (!cols.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
}
