import { z } from "zod";

export type Env = "testnet" | "mainnet";

export type Config = {
  port: number;
  publicUrl: string;
  agentKey: `0x${string}`;
  hedera: { testnet?: { account: string }; mainnet?: { account: string } };
  dbPath: string;
  corsOrigins: string[];
  enabledNetworks: Env[];
  libertaiApiBase: string;
  blockrunApiBase: string;
  baseRpcUrl: string;
  agentModel: string;
  maxPaymentUsd: number;
  dailyBaseBudgetUsd: number;
  basePayToAllowlist: string[];
  saucerswapApiKey?: string;
  hcs: {
    testnet?: { ledgerTopic: string; decisionsTopic: string };
    mainnet?: { ledgerTopic: string; decisionsTopic: string };
  };
};

// Empty strings count as unset so `.env` files with blank values behave like absent ones.
const optional = z.preprocess((v) => (v === "" ? undefined : v), z.string().optional());
const withDefault = (def: string) =>
  z.preprocess((v) => (v === "" ? undefined : v), z.string().default(def));

const networkList = z
  .string()
  .transform((s) => s.split(",").map((n) => n.trim()).filter(Boolean))
  .pipe(z.array(z.enum(["testnet", "mainnet"])).min(1));

const schema = z.object({
  AGENT_PRIVATE_KEY: z.string({ error: "AGENT_PRIVATE_KEY is required" }).regex(
    /^0x[0-9a-fA-F]{64}$/,
    "AGENT_PRIVATE_KEY must be a 0x-prefixed 32-byte hex string",
  ),
  PORT: z.preprocess((v) => (v === "" ? undefined : v), z.coerce.number().int().min(1).max(65535).default(3000)),
  PUBLIC_URL: withDefault("http://localhost:3000"),
  DB_PATH: withDefault("data/rhizo.db"),
  ENABLED_NETWORKS: z.preprocess((v) => (v === "" ? undefined : v), networkList.default(["testnet"])),
  LIBERTAI_API_BASE: withDefault("https://api.libertai.io"),
  BLOCKRUN_API_BASE: withDefault("https://blockrun.ai/api"),
  BASE_RPC_URL: withDefault("https://mainnet.base.org"),
  AGENT_MODEL: withDefault("deepseek/deepseek-chat"),
  MAX_PAYMENT_USD: z.preprocess((v) => (v === "" ? undefined : v), z.coerce.number().positive().default(0.05)),
  DAILY_BASE_BUDGET_USD: z.preprocess((v) => (v === "" ? undefined : v), z.coerce.number().positive().default(2)),
  BASE_PAYTO_ALLOWLIST: withDefault(""),
  CORS_ORIGINS: z.preprocess((v) => (v === "" ? undefined : v), z.string().default("")),
  SAUCERSWAP_API_KEY: optional,
  HEDERA_TESTNET_ACCOUNT: optional,
  HEDERA_MAINNET_ACCOUNT: optional,
  HCS_TESTNET_LEDGER_TOPIC: optional,
  HCS_TESTNET_DECISIONS_TOPIC: optional,
  HCS_MAINNET_LEDGER_TOPIC: optional,
  HCS_MAINNET_DECISIONS_TOPIC: optional,
});

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid configuration: ${issues}`);
  }
  const e = parsed.data;

  const hedera: Config["hedera"] = {};
  if (e.HEDERA_TESTNET_ACCOUNT) hedera.testnet = { account: e.HEDERA_TESTNET_ACCOUNT };
  if (e.HEDERA_MAINNET_ACCOUNT) hedera.mainnet = { account: e.HEDERA_MAINNET_ACCOUNT };

  const hcs: Config["hcs"] = {};
  if (e.HCS_TESTNET_LEDGER_TOPIC && e.HCS_TESTNET_DECISIONS_TOPIC) {
    hcs.testnet = { ledgerTopic: e.HCS_TESTNET_LEDGER_TOPIC, decisionsTopic: e.HCS_TESTNET_DECISIONS_TOPIC };
  }
  if (e.HCS_MAINNET_LEDGER_TOPIC && e.HCS_MAINNET_DECISIONS_TOPIC) {
    hcs.mainnet = { ledgerTopic: e.HCS_MAINNET_LEDGER_TOPIC, decisionsTopic: e.HCS_MAINNET_DECISIONS_TOPIC };
  }

  return {
    port: e.PORT,
    publicUrl: e.PUBLIC_URL,
    agentKey: e.AGENT_PRIVATE_KEY as `0x${string}`,
    hedera,
    dbPath: e.DB_PATH,
    corsOrigins: e.CORS_ORIGINS.split(",").map((o) => o.trim()).filter(Boolean),
    enabledNetworks: e.ENABLED_NETWORKS,
    libertaiApiBase: e.LIBERTAI_API_BASE,
    blockrunApiBase: e.BLOCKRUN_API_BASE,
    baseRpcUrl: e.BASE_RPC_URL,
    agentModel: e.AGENT_MODEL,
    maxPaymentUsd: e.MAX_PAYMENT_USD,
    dailyBaseBudgetUsd: e.DAILY_BASE_BUDGET_USD,
    basePayToAllowlist: e.BASE_PAYTO_ALLOWLIST.split(",").map((a) => a.trim().toLowerCase()).filter(Boolean),
    saucerswapApiKey: e.SAUCERSWAP_API_KEY,
    hcs,
  };
}
