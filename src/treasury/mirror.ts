import type { Env } from "../config.js";

export const MAINNET_MIRROR = "https://mainnet.mirrornode.hedera.com";
export const MIRROR_BASE: Record<Env, string> = { testnet: "https://testnet.mirrornode.hedera.com", mainnet: MAINNET_MIRROR };

/** Long-zero EVM address of a Hedera entity id (0.0.n). */
export function longZero(id: string): `0x${string}` {
  const num = Number(id.split(".")[2]);
  if (!Number.isSafeInteger(num)) throw new Error(`bad entity id ${id}`);
  return `0x${num.toString(16).padStart(40, "0")}`;
}

export type MirrorDeps = { mirrorBase?: string; fetchImpl?: typeof fetch };

export async function mirrorGet(path: string, deps: MirrorDeps = {}): Promise<any> {
  const base = (deps.mirrorBase ?? MAINNET_MIRROR).replace(/\/+$/, "");
  const res = await (deps.fetchImpl ?? fetch)(`${base}${path}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`mirror node returned ${res.status} for ${path}`);
  return res.json();
}

/** Read-only EVM call through the mirror node (`/api/v1/contracts/call`); returns the hex result. */
export async function mirrorCall(
  call: { to: string; data: string; from?: string; value?: number; gas?: number; estimate?: boolean },
  deps: MirrorDeps = {},
): Promise<`0x${string}`> {
  const base = (deps.mirrorBase ?? MAINNET_MIRROR).replace(/\/+$/, "");
  const res = await (deps.fetchImpl ?? fetch)(`${base}/api/v1/contracts/call`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ block: "latest", estimate: false, ...call }),
    signal: AbortSignal.timeout(20_000),
  });
  const json: any = await res.json().catch(() => undefined);
  if (!res.ok || typeof json?.result !== "string") {
    const msgs = (json?._status?.messages ?? []).map((m: any) => [m.message, m.data].filter(Boolean).join(" ")).join("; ");
    throw new Error(`contract call to ${call.to} failed (${res.status}): ${msgs || "no result"}`);
  }
  return json.result;
}

export type AccountInfo = {
  account: string;
  evmAddress: `0x${string}`;
  hbar: number;
  usdcAtomic: bigint;
  stakedNodeId: number | null;
  pendingRewardHbar: number;
  declineReward: boolean;
  stakePeriodStart: string | null;
};

export async function readAccount(account: string, usdcToken: string, deps: MirrorDeps = {}): Promise<AccountInfo> {
  const a = await mirrorGet(`/api/v1/accounts/${account}`, deps);
  const tokens: any[] = a?.balance?.tokens ?? [];
  const usdc = tokens.find((t) => t.token_id === usdcToken);
  return {
    account,
    evmAddress: (a.evm_address ?? longZero(account)) as `0x${string}`,
    hbar: Number(a?.balance?.balance ?? 0) / 1e8,
    usdcAtomic: BigInt(usdc?.balance ?? 0),
    stakedNodeId: typeof a.staked_node_id === "number" ? a.staked_node_id : null,
    pendingRewardHbar: Number(a.pending_reward ?? 0) / 1e8,
    declineReward: !!a.decline_reward,
    stakePeriodStart: a.stake_period_start ? new Date(Number(String(a.stake_period_start).split(".")[0]) * 1000).toISOString() : null,
  };
}

export type NodeInfo = {
  nodeId: number;
  description: string;
  /** Tinybars earned per whole HBAR staked in the last staking period (one day). */
  rewardRateStart: number;
  /** Consensus weight at the start of the staking period. */
  stakeHbar: number;
  /** 0 when the mirror reports none. Below it a node has no consensus weight and earns nothing. */
  minStakeHbar: number;
  /** 0 when the mirror reports none. */
  maxStakeHbar: number;
};

// The node-level `decline_reward` (HIP-1064) is the operator's opt-out of node rewards; accounts staked to such a node
// still earn `reward_rate_start`, so it is not read.
export async function readNodes(deps: MirrorDeps = {}): Promise<NodeInfo[]> {
  const out: NodeInfo[] = [];
  let path: string | undefined = "/api/v1/network/nodes?limit=25";
  for (let i = 0; path && i < 10; i++) {
    const body = await mirrorGet(path, deps);
    for (const n of body?.nodes ?? []) {
      out.push({
        nodeId: Number(n.node_id),
        description: String(n.description ?? "").slice(0, 60),
        rewardRateStart: Number(n.reward_rate_start ?? 0),
        stakeHbar: Number(n.stake ?? 0) / 1e8,
        minStakeHbar: Number(n.min_stake ?? 0) / 1e8,
        maxStakeHbar: Number(n.max_stake ?? 0) / 1e8,
      });
    }
    path = typeof body?.links?.next === "string" ? body.links.next : undefined;
  }
  return out;
}

/** Nodes that currently earn: at or above min stake and not over max stake. */
export function earningNodes(nodes: NodeInfo[]): NodeInfo[] {
  return nodes.filter((n) => !(n.stakeHbar < n.minStakeHbar) && !(n.maxStakeHbar > 0 && n.stakeHbar > n.maxStakeHbar));
}

/** Highest reward rate among earning nodes (all nodes when none earns); ties go to the node with the least stake. */
export function bestNode(nodes: NodeInfo[]): NodeInfo | undefined {
  const pool = earningNodes(nodes);
  return [...(pool.length ? pool : nodes)].sort((a, b) => b.rewardRateStart - a.rewardRateStart || a.stakeHbar - b.stakeHbar)[0];
}

export type StakeNetwork = {
  /** Tinybars per whole HBAR per day at the network maximum. */
  maxRewardRatePerHbar: number;
  periodFrom: string;
  periodTo: string;
};

const tsIso = (t: unknown) => new Date(Number(String(t).split(".")[0]) * 1000).toISOString();

export async function readStakeNetwork(deps: MirrorDeps = {}): Promise<StakeNetwork> {
  const b = await mirrorGet("/api/v1/network/stake", deps);
  return { maxRewardRatePerHbar: Number(b.max_staking_reward_rate_per_hbar), periodFrom: tsIso(b.staking_period?.from), periodTo: tsIso(b.staking_period?.to) };
}

export type RewardPayout = { at: string; hbar: number };

/** Most recent staking reward payout to the account; null when it never received one. */
export async function readLastReward(account: string, deps: MirrorDeps = {}): Promise<RewardPayout | null> {
  const b = await mirrorGet(`/api/v1/accounts/${account}/rewards?limit=1&order=desc`, deps);
  const r = b?.rewards?.[0];
  return r ? { at: tsIso(r.timestamp), hbar: Number(r.amount) / 1e8 } : null;
}

/** Fee in HBAR of the account's most recent paid, successful transaction of `type` (mirror name, e.g. CRYPTOAPPROVEALLOWANCE); null when none. */
export async function readLastFeeHbar(account: string, type: string, deps: MirrorDeps = {}): Promise<number | null> {
  const b = await mirrorGet(`/api/v1/transactions?account.id=${account}&transactiontype=${type}&order=desc&limit=10`, deps);
  const paid = (b?.transactions ?? []).find((t: any) => t.result === "SUCCESS" && Number(t.charged_tx_fee) > 0);
  return paid ? Number(paid.charged_tx_fee) / 1e8 : null;
}

/** Fee in HBAR of the account's most recent paid CRYPTOUPDATEACCOUNT (a staking change); null when none. */
export const readStakeChangeFeeHbar = (account: string, deps: MirrorDeps = {}) => readLastFeeHbar(account, "CRYPTOUPDATEACCOUNT", deps);

/** Current ContractCall gas price in tinybars per gas; only consumed gas is charged (HIP-1249). */
export async function readContractGasPriceTinybar(deps: MirrorDeps = {}): Promise<number> {
  const b = await mirrorGet("/api/v1/network/fees", deps);
  const gas = Number((b?.fees ?? []).find((f: any) => f.transaction_type === "ContractCall")?.gas);
  if (!(gas > 0)) throw new Error("no ContractCall gas price in /network/fees");
  return gas;
}
