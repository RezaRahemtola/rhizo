import { z } from "zod";

export type Env = "testnet" | "mainnet";

export type Config = {
  port: number;
  /** Reverse proxies in front of the API; X-Forwarded-For is trusted for that many hops. */
  trustProxyHops: number;
  publicUrl: string;
  /** Public web app (storefront and agent dashboard). */
  webUrl: string;
  agentKey: `0x${string}`;
  hedera: { testnet?: { account: string }; mainnet?: { account: string } };
  dbPath: string;
  corsOrigins: string[];
  enabledNetworks: Env[];
  libertaiApiBase: string;
  blockrunApiBase: string;
  baseRpcUrl: string;
  /** Free first-pass model of the agent loop. */
  /** First entry of agentModels, for labels. */
  agentModel: string;
  /** Free models tried in order until one answers. */
  agentModels: string[];
  /** Paid model the agent escalates to; only it may propose swaps that run. */
  agentEscalationModel: string;
  /** `networks`: where an agent runs when `enabled`; `dryRun` applies to all of them. */
  agent: { enabled: boolean; networks: Env[]; dryRun: boolean; intervalMs: number; maxSteps: number };
  saucerswapApiKey?: string;
  /** HCS-14 UAID of the agent, published in /.well-known/agent.json. */
  agentUaid?: string;
  /** Agent id in the ERC-8004 IdentityRegistry on Hedera testnet. */
  agentErc8004Id?: number;
  /** Hedera account IDs and EVM addresses controlled by the owner; payments from them are owner revenue. */
  ownerAddresses: string[];
  /** Raw CAPITAL_ENTRIES JSON; validated at boot by recordCapitalEntries, never here. */
  capitalEntries?: string;
  alephApiBase: string;
  /** LibertAI x402 endpoint selling Aleph credits (USDC on Base). */
  libertaiCreditsUrl: string;
  /** Set when running inside the TEE beta enclave (TEE_MODE=true). */
  tee?: {
    alephOwner: `0x${string}`;
    alephApiBase: string;
    creditsUrl: string;
    /** Epoch ms the enclave key was created (TEE_WALLET_CREATED_AT, set by boot): no Base transfer to it is older. */
    walletCreatedAtMs?: number;
  };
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
  TRUST_PROXY_HOPS: z.preprocess((v) => (v === "" ? undefined : v), z.coerce.number().int().min(0).max(10).default(0)),
  PUBLIC_URL: withDefault("http://localhost:3000"),
  DB_PATH: withDefault("data/rhizo.db"),
  ENABLED_NETWORKS: z.preprocess((v) => (v === "" ? undefined : v), networkList.default(["testnet"])),
  LIBERTAI_API_BASE: withDefault("https://api.libertai.io"),
  BLOCKRUN_API_BASE: withDefault("https://blockrun.ai/api"),
  BASE_RPC_URL: withDefault("https://mainnet.base.org"),
  AGENT_MODEL: withDefault("nvidia/nemotron-3-super-120b,nvidia/nemotron-3.5-bolt,poolside/laguna-xs-2.1"),
  AGENT_ESCALATION_MODEL: withDefault("deepseek/deepseek-reasoner"),
  AGENT_ENABLED: z.preprocess((v) => (v === "" ? undefined : v), z.enum(["true", "false"]).default("false")),
  AGENT_NETWORKS: z.preprocess((v) => (v === "" ? undefined : v), networkList.default(["mainnet"])),
  AGENT_DRY_RUN: z.preprocess((v) => (v === "" ? undefined : v), z.enum(["true", "false"]).default("true")),
  AGENT_INTERVAL_MS: z.preprocess((v) => (v === "" ? undefined : v), z.coerce.number().int().min(60_000).default(4 * 3600_000)),
  AGENT_MAX_STEPS: z.preprocess((v) => (v === "" ? undefined : v), z.coerce.number().int().min(1).max(10).default(3)),
  CORS_ORIGINS: z.preprocess((v) => (v === "" ? undefined : v), z.string().default("")),
  SAUCERSWAP_API_KEY: optional,
  AGENT_UAID: optional,
  WEB_URL: z.preprocess((v) => (v === "" ? undefined : v), z.string().url().default("https://rhizo.reza.dev")),
  AGENT_ERC8004_ID: z.preprocess((v) => (v === "" ? undefined : v), z.coerce.number().int().nonnegative().optional()),
  OWNER_ADDRESSES: z.preprocess((v) => (v === "" ? undefined : v), z.string().default("")),
  CAPITAL_ENTRIES: optional,
  TEE_MODE: z.preprocess((v) => (v === "" ? undefined : v), z.enum(["true", "false"]).default("false")),
  ALEPH_CREDITS_OWNER: optional,
  TEE_WALLET_CREATED_AT: z.preprocess((v) => (v === "" ? undefined : v), z.coerce.number().int().positive().optional()),
  ALEPH_API_BASE: withDefault("https://api2.aleph.im"),
  LIBERTAI_CREDITS_URL: withDefault("https://api.libertai.io/libertai/aleph-credits"),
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

  let tee: Config["tee"];
  if (e.TEE_MODE === "true") {
    if (!e.ALEPH_CREDITS_OWNER || !/^0x[0-9a-fA-F]{40}$/.test(e.ALEPH_CREDITS_OWNER)) {
      throw new Error("Invalid configuration: TEE_MODE=true requires ALEPH_CREDITS_OWNER (0x-prefixed 20-byte address)");
    }
    if (e.ENABLED_NETWORKS.length !== 1 || e.ENABLED_NETWORKS[0] !== "mainnet") {
      throw new Error("Invalid configuration: TEE_MODE=true requires ENABLED_NETWORKS=mainnet");
    }
    tee = {
      alephOwner: e.ALEPH_CREDITS_OWNER as `0x${string}`,
      alephApiBase: e.ALEPH_API_BASE,
      creditsUrl: e.LIBERTAI_CREDITS_URL,
      ...(e.TEE_WALLET_CREATED_AT !== undefined ? { walletCreatedAtMs: e.TEE_WALLET_CREATED_AT } : {}),
    };
  }

  return {
    port: e.PORT,
    trustProxyHops: e.TRUST_PROXY_HOPS,
    publicUrl: e.PUBLIC_URL,
    webUrl: e.WEB_URL,
    agentKey: e.AGENT_PRIVATE_KEY as `0x${string}`,
    hedera,
    dbPath: e.DB_PATH,
    corsOrigins: e.CORS_ORIGINS.split(",").map((o) => o.trim()).filter(Boolean),
    enabledNetworks: e.ENABLED_NETWORKS,
    libertaiApiBase: e.LIBERTAI_API_BASE,
    blockrunApiBase: e.BLOCKRUN_API_BASE,
    baseRpcUrl: e.BASE_RPC_URL,
    agentModel: e.AGENT_MODEL.split(",")[0]!.trim(),
    agentModels: e.AGENT_MODEL.split(",").map((m) => m.trim()).filter(Boolean),
    agentEscalationModel: e.AGENT_ESCALATION_MODEL,
    agent: { enabled: e.AGENT_ENABLED === "true", networks: [...new Set(e.AGENT_NETWORKS)], dryRun: e.AGENT_DRY_RUN !== "false", intervalMs: e.AGENT_INTERVAL_MS, maxSteps: e.AGENT_MAX_STEPS },
    saucerswapApiKey: e.SAUCERSWAP_API_KEY,
    agentUaid: e.AGENT_UAID,
    agentErc8004Id: e.AGENT_ERC8004_ID,
    ownerAddresses: e.OWNER_ADDRESSES.split(",").map((a) => a.trim()).filter(Boolean),
    capitalEntries: e.CAPITAL_ENTRIES,
    alephApiBase: e.ALEPH_API_BASE,
    libertaiCreditsUrl: e.LIBERTAI_CREDITS_URL,
    tee,
    hcs,
  };
}
