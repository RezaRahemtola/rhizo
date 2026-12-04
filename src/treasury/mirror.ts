export const MAINNET_MIRROR = "https://mainnet.mirrornode.hedera.com";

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
  /** Tinybars paid per HBAR staked per day, from the start of the current period. */
  rewardRateStart: number;
  stakeHbar: number;
  maxStakeHbar: number;
};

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
        maxStakeHbar: Number(n.max_stake ?? 0) / 1e8,
      });
    }
    path = typeof body?.links?.next === "string" ? body.links.next : undefined;
  }
  return out;
}

/** Highest reward rate; ties go to the node with the least stake. */
export function bestNode(nodes: NodeInfo[]): NodeInfo | undefined {
  return [...nodes].sort((a, b) => b.rewardRateStart - a.rewardRateStart || a.stakeHbar - b.stakeHbar)[0];
}
