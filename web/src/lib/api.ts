export type Env = "testnet" | "mainnet";

export const API_URL = (import.meta.env.VITE_API_URL || "https://api.rhizo.reza.dev").replace(/\/+$/, "");
/** The TEE beta's attesting proxy. In dev with VITE_BETA_PROXY_TARGET set, the Vite server proxies /beta-api to it. */
export const BETA_API_URL = (
  import.meta.env.VITE_BETA_API_URL ||
  (import.meta.env.DEV && import.meta.env.VITE_BETA_PROXY_TARGET ? "/beta-api" : "https://beta-api.rhizo.reza.dev")
).replace(/\/+$/, "");
export const MIRROR_OVERRIDE = import.meta.env.VITE_MIRROR_NODE_URL?.replace(/\/+$/, "") || undefined;

// API- and mirror-supplied URLs become links only over https, so a bad value cannot inject javascript: or similar.
export function httpsOnly(u: string | null | undefined): string | undefined {
  return typeof u === "string" && u.startsWith("https:") ? u : undefined;
}

export type NetworkInfo = {
  env: Env;
  account: string;
  ledgerTopic?: string;
  decisionsTopic?: string;
  usdcToken: string;
  facilitator: string;
  /** Flat price of a free-upstream model on this network. */
  pricePerRequestUsd?: number;
};

export type GasItem = {
  txId: string;
  consensusTimestamp: string;
  type: string;
  label: string;
  feeHbar: string;
  feeUsd: number;
  explorerUrl: string;
  owner?: boolean;
};

export type GasCategory = {
  key: string;
  label: string;
  count: number;
  feeHbar: string;
  feeUsd: number;
};

export type GasDetails = {
  totalHbar: string | null;
  totalUsd: number | null;
  count: number;
  categories: GasCategory[];
  items: GasItem[];
  truncated: boolean;
};

export type PnlPoint = { ts: string; kind: string; label: string; deltaUsd: number; cumulativeUsd: number };

export type PnlSeries = {
  env: Env;
  includeSetup: boolean;
  /** Net P&L before the first point (older events folded in past the cap). */
  startUsd: number;
  aggregatedEvents: number;
  capped: boolean;
  totalEvents: number;
  finalUsd: number;
  points: PnlPoint[];
};

export type BaseBalance = { address: string; usdc: string | null; eth: string | null; explorerUrl: string };

export type Info = {
  networks: NetworkInfo[];
  pricePerRequestUsd: number;
  publicUrl: string;
  mirrorNode: Record<Env, string>;
};

export type Summary = {
  revenueUsd: number;
  costsUsd: number;
  /** Part of costsUsd: the agent's own reasoning, paid upstream at cost. */
  agentInferenceUsd?: number;
  yieldUsd?: number;
  ownerRevenueUsd: number;
  ownerRequests: number;
  ownerCostUsd: number;
  ownerNetUsd: number;
  /** Mainnet only: Hedera fees paid by the agent account; null on testnet or before the first mirror read. */
  gasUsd?: number | null;
  /** Same total in HBAR, decimal string with 8 decimals. */
  gasHbar?: string | null;
  netAfterGasUsd?: number | null;
  /** One-time account and topic setup fees; the rest is operating gas. */
  setupGasUsd?: number | null;
  setupGasHbar?: string | null;
  operatingGasUsd?: number | null;
  operatingGasHbar?: string | null;
  netAfterOperatingGasUsd?: number | null;
  /** Gas caused by owner usage; excluded from gasUsd and the net, included in ownerCostUsd. */
  ownerGasUsd?: number | null;
  ownerGasHbar?: string | null;
  capitalInUsd: number;
  capitalOutUsd: number;
  /** Net capital per chain and asset, non-zero only. */
  capitalBreakdown: { chain: string; asset: string; label: string; amount: string; usd: number }[];
  netUsd: number;
  uniquePayers: number;
  ownerPayers: number;
  paidRequests: number;
  hederaTxCount: number;
  /** Aleph credit sales to external payers; already part of revenueUsd and costsUsd. */
  computeCredits: { count: number; volumeUsd: number; revenueUsd: number; costUsd: number; marginUsd: number };
};

export type LedgerKind =
  | "revenue"
  | "refund"
  | "upstream_cost"
  | "agent_inference_cost"
  | "compute_cost"
  | "hedera_fee"
  | "trading_fee"
  | "swap"
  | "bridge"
  | "transfer"
  | "yield"
  | "owner_revenue"
  | "capital_in"
  | "capital_out"
  | "sale"
  | "owner_sale"
  | "setup_cost"
  | "staking";

type HcsLinks = { hcsTopic: string | null; hcsSeq: number | null; hcsExplorerUrl: string | null; hcsMirrorUrl: string | null };

export type LedgerEntry = HcsLinks & {
  id: number;
  ts: string;
  env: Env;
  kind: LedgerKind;
  chain: string;
  asset: string;
  amount: string;
  usdValue: number;
  /** Sale rows: USD value of the payment. `amount` and `refundAmount` are in `asset` (USDC or HBAR). */
  paidUsd?: string | null;
  counterparty: string | null;
  txId: string | null;
  explorerUrl: string | null;
  linkStatus: "linked" | "pending";
  requestId: string | null;
  decisionId: number | null;
  note: string | null;
  /** Sale rows only: one row per paid request. */
  model?: string | null;
  upstreamProvider?: string | null;
  upstreamCost?: string | null;
  upstreamTx?: string | null;
  upstreamExplorerUrl?: string | null;
  upstreamLink?: "linked" | "pending" | "unmatched" | null;
  refundAmount?: string | null;
  refundTx?: string | null;
  refundExplorerUrl?: string | null;
  margin?: string | null;
  saleStatus?: "pending" | "final" | "refund_owed" | null;
  /** Setup cost and staking rows: mirror transaction name. */
  gasType?: string;
};

export type Decision = HcsLinks & {
  id: number;
  cycleId: string;
  ts: string;
  env: Env;
  action: string;
  params: string | null;
  reasoning: string | null;
  inputsDigest: string | null;
  guardResult: string | null;
  outcome: string | null;
  /** Model whose actions the cycle used. */
  model: string | null;
  /** Why the free first pass handed the cycle to the stronger model. */
  escalation: string | null;
  firstModel: string | null;
  firstReasoning: string | null;
  /** Made in dry run mode: never executed. */
  dry: boolean;
  /** 1-based model turn within the cycle. */
  step: number;
};

export type TreasuryState = {
  at: string;
  env: Env;
  account: string;
  hedera: { hbar: number; usdc: number } | null;
  base: { usdc: number | null; eth: number | null } | null;
  pnl24h: { revenueUsd: number; upstreamUsd: number; inferenceUsd: number; otherCostsUsd: number; gasUsd: number | null; netUsd: number };
  avgDailyBaseSpendUsd: number;
  baseRunwayDays: number | null;
  prices: { chainlinkHbarUsd: number | null; chainlinkUpdatedAt: string | null; saucerHbarUsd: number | null; deviation: number | null };
  staking: { stakedNodeId: number | null; pendingRewardHbar: number; declineReward: boolean; stakePeriodStart: string | null } | null;
  stakingFacts: {
    earning: boolean;
    eligibleFrom: string | null;
    node: { yearlyPct: number } | null;
    current: { yearlyHbar: number };
    best: { nodeId: number; yearlyPct: number } | null;
  } | null;
  nodes: { nodeId: number; description: string; rewardRateStart: number }[];
  bestNodeId: number | null;
  bridge: { amountUsdc: number; feeHbar: number; feeUsd: number; feeShare: number; at: string } | null;
  ethUsd?: number | null;
  /** Null until read; hidden on the page while null and nothing is deposited. */
  aave?: { principalUsd: number; valueUsd: number; earnedUsd: number; apr: number; flags: { active: boolean; frozen: boolean; paused: boolean } } | null;
  /** TEE only: Aleph credits of the enclave VM's owner. */
  compute?: { credits: number; costPerHour: number; runwayDays: number | null } | null;
  counters: { swapsToday: number; lastStakeAt: string | null };
  errors: string[];
};

export type SwapRow = {
  id: number;
  ts: string;
  /** A bridge row's amount is the USDC sent to Base (negative); its usdValue is the fee. */
  kind: "swap" | "bridge";
  asset: string;
  amount: string;
  usdValue: number;
  txId: string | null;
  explorerUrl: string | null;
  decisionId: number | null;
  note: string | null;
};

export type DefiRow = {
  id: number;
  ts: string;
  kind: "transfer" | "yield";
  chain: string;
  asset: string;
  amount: string;
  usdValue: number;
  counterparty: string;
  txId: string | null;
  explorerUrl: string | null;
  note: string | null;
};

export type Treasury = {
  state: TreasuryState | null;
  swaps: SwapRow[];
  defi?: DefiRow[];
  /** escalationModel is null where the agent reasons with the free model only (testnet, staking only). */
  agent: { enabled: boolean; dryRun: boolean; intervalMs: number; model: string; escalationModel: string | null; stakingOnly: boolean };
};

export type Model = {
  id: string;
  name: string;
  context_length: number;
  description?: string;
  architecture?: { input_modalities?: string[]; output_modalities?: string[] };
  supported_parameters?: string[];
  rhizo?: {
    kind?: "chat" | "image" | "speech";
    slow?: boolean;
    available?: boolean;
    networks?: Env[];
    request_by_network?: Partial<Record<Env, string>>;
    min_fee?: string;
    upstream_billing?: "usage" | "max_tokens";
    sizes?: string[];
    default_size?: string;
    price_by_size?: Record<string, string>;
  };
  top_provider?: { context_length: number; max_completion_tokens: number };
  pricing: { request?: string; prompt?: string; completion?: string; input_cache_read?: string; per_image?: string; per_1k_chars?: string };
};

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} for ${url}`);
  return (await res.json()) as T;
}

/** Boot state the enclave serves at /api/tee. */
export type TeeStatus = {
  status: "awaiting_funding" | "starting" | "running" | "failed";
  identity: { evmAddress: string; publicKeyHex: string; bootedAt: string };
  account?: string;
  topics?: { ledger: string; decisions: string };
  measurement?: string;
  reportHex?: string;
  reportDataHex: string;
  genesis?: { topic: string; seq: number };
  error?: string;
  /** ALEPH_CREDITS_OWNER baked into the measured image: the address that must publish the V-PROGRAM. */
  alephOwner?: string;
};

/** The attesting proxy's latest verification of the enclave, at /api/tee/attestation. */
export type TeeAttestation = {
  verified: boolean;
  itemHash: string;
  host?: string;
  port?: number;
  measurement?: string;
  certSpkiSha256?: string;
  certHex?: string;
  reportHex?: string | null;
  verifiedAt?: string;
  tcbFloor: { bootloader: number; tee: number; snp: number; microcode: number; fmc?: number };
  error?: string;
  /** Git commit and sha256 of the deployed workload image; null when the proxy was not given them. */
  sourceCommit?: string | null;
  imageSha256?: string | null;
};

/** Aleph credits of an address, from GET /compute/balance (Hedera mainnet API only). */
export type ComputeBalance = {
  address: string;
  credits: number;
  usd: number;
  costPerHourUsd: number;
  /** null when nothing running bills the address. */
  runwayDays: number | null;
};

/** Throws the API's `{ error }` message, which is meant for the user as is. */
async function computeBalance(base: string, address: string): Promise<ComputeBalance> {
  const res = await fetch(`${base}/compute/balance?address=${encodeURIComponent(address)}`, { headers: { accept: "application/json" } });
  if (res.ok) return (await res.json()) as ComputeBalance;
  const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
  const message = typeof body?.error === "string" ? body.error : res.status === 404 ? "compute credits are not available on this API" : `${res.status} ${res.statusText}`;
  throw new Error(message);
}

export function createApi(base: string) {
  return {
    /** Prefix of every query key for this API, so two APIs never share cache entries. */
    base,
    info: () => getJson<Info>(`${base}/api/info`),
    summary: (env: Env) => getJson<Summary>(`${base}/api/summary?env=${env}`),
    entries: (env: Env, limit: number, offset: number) =>
      getJson<LedgerEntry[]>(`${base}/api/entries?env=${env}&limit=${limit}&offset=${offset}`),
    pnl: (env: Env, includeSetup: boolean) => getJson<PnlSeries>(`${base}/api/pnl?env=${env}&includeSetup=${includeSetup}`),
    balances: (env: Env) => getJson<{ base: BaseBalance | null }>(`${base}/api/balances?env=${env}`),
    gas: (env: Env) => getJson<GasDetails>(`${base}/api/gas?env=${env}`),
    decisions: (env: Env, limit: number) => getJson<Decision[]>(`${base}/api/decisions?env=${env}&limit=${limit}`),
    treasury: (env: Env) => getJson<Treasury>(`${base}/api/treasury?env=${env}`),
    models: async () => (await getJson<{ data: Model[] }>(`${base}/v1/models`)).data,
    tee: () => getJson<TeeStatus>(`${base}/api/tee`),
    teeAttestation: () => getJson<TeeAttestation>(`${base}/api/tee/attestation`),
    computeBalance: (address: string) => computeBalance(base, address),
  };
}

export type Api = ReturnType<typeof createApi>;

export const api = createApi(API_URL);
export const betaApi = createApi(BETA_API_URL);

export type TopicMessage = {
  seq: number;
  consensusTimestamp: string;
  payer: string;
  raw: string;
  body: Record<string, unknown> | null;
};

type MirrorMessages = {
  messages?: { sequence_number: number; consensus_timestamp: string; payer_account_id: string; message: string }[];
};

function decodeBase64Utf8(b64: string): string {
  const bin = atob(b64);
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function decodeMessage(m: NonNullable<MirrorMessages["messages"]>[number]): TopicMessage | null {
  try {
    const raw = decodeBase64Utf8(m.message);
    let body: Record<string, unknown> | null = null;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object") body = parsed as Record<string, unknown>;
    } catch {}
    return { seq: m.sequence_number, consensusTimestamp: m.consensus_timestamp, payer: m.payer_account_id, raw, body };
  } catch {
    return null;
  }
}

/** Reads the mirror node directly, then through the Rhizo API when the public mirror node refuses this browser. */
async function mirrorJson<T>(direct: string, viaApi: string | undefined): Promise<T> {
  try {
    return await getJson<T>(direct);
  } catch (err) {
    if (!viaApi) throw err;
    return getJson<T>(viaApi);
  }
}

/** The Rhizo API and network whose /api/mirror routes serve a mirror read the browser was refused. */
export type MirrorFallback = { base: string; env: Env };

export async function topicMessages(mirrorBase: string, topic: string, limit: number, fallback?: MirrorFallback): Promise<TopicMessage[]> {
  const data = await mirrorJson<MirrorMessages>(
    `${mirrorBase}/api/v1/topics/${topic}/messages?order=desc&limit=${limit}`,
    fallback && `${fallback.base}/api/mirror/${fallback.env}/topics/${topic}/messages?limit=${limit}`,
  );
  return (data.messages ?? []).flatMap((m) => decodeMessage(m) ?? []);
}

export type AccountBalance = { hbar: number; tokens: { tokenId: string; atomic: number }[]; asOf: string };

export async function accountBalance(mirrorBase: string, account: string, fallback?: MirrorFallback): Promise<AccountBalance> {
  const data = await mirrorJson<{ balance: { balance: number; timestamp: string; tokens: { token_id: string; balance: number }[] } }>(
    `${mirrorBase}/api/v1/accounts/${account}?transactions=false`,
    fallback && `${fallback.base}/api/mirror/${fallback.env}/accounts/${account}`,
  );
  return {
    hbar: data.balance.balance / 1e8,
    tokens: data.balance.tokens.map((t) => ({ tokenId: t.token_id, atomic: t.balance })),
    asOf: data.balance.timestamp,
  };
}
