CREATE TABLE IF NOT EXISTS ledger_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  env TEXT NOT NULL CHECK (env IN ('testnet', 'mainnet')),
  kind TEXT NOT NULL,
  chain TEXT NOT NULL,
  asset TEXT NOT NULL,
  amount TEXT NOT NULL,
  usd_value REAL NOT NULL,
  counterparty TEXT,
  tx_id TEXT,
  explorer_url TEXT,
  link_status TEXT NOT NULL DEFAULT 'linked' CHECK (link_status IN ('linked', 'pending')),
  request_id TEXT,
  decision_id INTEGER,
  note TEXT,
  hcs_topic TEXT,
  hcs_seq INTEGER,
  hcs_error TEXT
);
CREATE INDEX IF NOT EXISTS idx_ledger_env_kind ON ledger_entries (env, kind);
CREATE INDEX IF NOT EXISTS idx_ledger_env_id ON ledger_entries (env, id);
CREATE INDEX IF NOT EXISTS idx_ledger_env_ts ON ledger_entries (env, ts DESC, id DESC);

CREATE TABLE IF NOT EXISTS requests (
  id TEXT PRIMARY KEY,
  ts TEXT NOT NULL,
  env TEXT NOT NULL CHECK (env IN ('testnet', 'mainnet')),
  payer TEXT,
  model TEXT NOT NULL,
  provider TEXT,
  price TEXT NOT NULL,
  prompt_tokens INTEGER,
  completion_tokens INTEGER,
  upstream_cost REAL,
  status TEXT NOT NULL DEFAULT 'pending',
  settle_tx TEXT,
  refund_tx TEXT
);

CREATE TABLE IF NOT EXISTS decisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  cycle_id TEXT NOT NULL,
  ts TEXT NOT NULL,
  env TEXT NOT NULL CHECK (env IN ('testnet', 'mainnet')),
  action TEXT NOT NULL,
  params TEXT,
  reasoning TEXT,
  inputs_digest TEXT,
  guard_result TEXT,
  outcome TEXT,
  hcs_topic TEXT,
  hcs_seq INTEGER,
  hcs_error TEXT,
  model TEXT,
  escalation TEXT,
  first_model TEXT,
  first_reasoning TEXT,
  dry INTEGER NOT NULL DEFAULT 0,
  step INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS capital_cursor (
  env TEXT PRIMARY KEY CHECK (env IN ('testnet', 'mainnet')),
  ts TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS upstream_link_cursor (
  env TEXT PRIMARY KEY CHECK (env IN ('testnet', 'mainnet')),
  block INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS base_capital_cursor (
  env TEXT PRIMARY KEY CHECK (env IN ('mainnet')),
  block INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS base_transfers (
  tx_hash TEXT NOT NULL,
  log_index INTEGER NOT NULL,
  block INTEGER NOT NULL,
  ts INTEGER NOT NULL,
  to_addr TEXT NOT NULL,
  amount TEXT NOT NULL,
  PRIMARY KEY (tx_hash, log_index)
);

CREATE TABLE IF NOT EXISTS action_gas (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  action TEXT NOT NULL,
  gas_used INTEGER NOT NULL,
  tx_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_action_gas ON action_gas (action, id DESC);
