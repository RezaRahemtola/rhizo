import type { Env } from "../config.js";
import { log } from "../log.js";

/**
 * Hedera network fees the agent account paid, from the mirror node. Read-only: no ledger
 * rows, no HCS messages. Fees are summed in tinybars incrementally (by consensus timestamp) and
 * converted to USD at the mainnet HBAR rate (also for testnet, so testnet reads as the mainnet-equivalent
 * cost), so older fees are valued at today's rate.
 */
export type GasTrackerDeps = {
  /** Agent account on `network`, e.g. 0.0.10975873. */
  account: string;
  /** Defaults to mainnet. */
  network?: Env;
  /** Mirror node for the account's transactions; defaults to the one for `network`. */
  mirrorBase?: string;
  /** Mirror node for the HBAR exchange rate; defaults to mainnet. */
  rateBase?: string;
  fetchImpl?: typeof fetch;
  ttlMs?: number;
  now?: () => number;
  /** Caps one refresh; the rest is picked up by the next one. */
  maxPages?: number;
  /** HCS topic ids, used to name the topic-creation transactions. */
  ledgerTopic?: string;
  decisionsTopic?: string;
  /** Executed stake_hbar transactions (SDK-form id to node id); their account updates are operating gas, not setup. */
  stakeTxs?: () => Map<string, number>;
  /** Transaction ids (any spelling) caused by owner usage: owner sale refunds and the HCS messages of owner rows. Their fees leave the totals. */
  ownerTxs?: () => Set<string> | Promise<Set<string>>;
};

/** What the dashboard routes read from a tracker. */
export type GasSource = Pick<GasTracker, "current" | "currentHbar"> & Partial<Pick<GasTracker, "details">>;
export type GasByEnv = Partial<Record<Env, GasSource>>;

export type GasTracker = {
  /** Last good USD value (undefined until the first refresh succeeds); starts a refresh when stale. */
  current: () => number | undefined;
  /** Last good total in HBAR as a decimal string with 8 decimals (undefined until the first refresh succeeds). */
  currentHbar: () => string | undefined;
  /** Per-transaction detail, newest first; undefined until the first refresh succeeds. Starts a refresh when stale. */
  details: () => GasDetails | undefined;
  refresh: () => Promise<void>;
};

export type GasItem = {
  /** SDK form, 0.0.x@seconds.nanos. */
  txId: string;
  consensusTimestamp: string;
  /** Mirror transaction name, e.g. CONSENSUSSUBMITMESSAGE. */
  type: string;
  label: string;
  /** Decimal HBAR, 8 decimals. */
  feeHbar: string;
  feeUsd: number;
  explorerUrl: string;
  /** One-time account/topic setup rather than operating gas. */
  setup: boolean;
  /** Caused by owner usage; excluded from every total and category except the "owner" one. */
  owner: boolean;
};

export type GasCategory = {
  key: "hcs_messages" | "hcs_topics" | "transfers" | "treasury" | "staking" | "account_setup" | "other" | "owner";
  label: string;
  count: number;
  /** Decimal HBAR, 8 decimals. */
  feeHbar: string;
  feeUsd: number;
};

export type GasDetails = {
  /** Totals exclude owner-attributed gas. */
  totalHbar: string;
  totalUsd: number;
  setupHbar: string;
  setupUsd: number;
  operatingHbar: string;
  operatingUsd: number;
  /** Fees of owner-attributed transactions, outside every other total. */
  ownerHbar: string;
  ownerUsd: number;
  /** All agent-paid transactions seen, including any beyond `items`. */
  count: number;
  /** Totals per fee category over every transaction seen (not capped), in display order; empty categories are omitted. */
  categories: GasCategory[];
  /** Newest first, capped at MAX_ITEMS. */
  items: GasItem[];
  /** True when `count` exceeds the items returned. */
  truncated: boolean;
};

const MAX_ITEMS = 5000;

const MIRROR: Record<Env, string> = { testnet: "https://testnet.mirrornode.hedera.com", mainnet: "https://mainnet.mirrornode.hedera.com" };

const CATEGORIES: { key: GasCategory["key"]; label: string }[] = [
  { key: "hcs_messages", label: "HCS messages" },
  { key: "hcs_topics", label: "HCS topic creation" },
  { key: "transfers", label: "Refunds & transfers" },
  { key: "treasury", label: "Treasury (swaps)" },
  { key: "staking", label: "Staking" },
  { key: "account_setup", label: "Account setup" },
  { key: "other", label: "Other" },
  { key: "owner", label: "Owner usage" },
];

function categoryOf(name: string, setup: string | undefined, staking: boolean): GasCategory["key"] {
  if (staking) return "staking";
  if (name === "CONSENSUSSUBMITMESSAGE") return "hcs_messages";
  if (name === "CONSENSUSCREATETOPIC") return "hcs_topics";
  if (name === "CRYPTOTRANSFER" && !setup) return "transfers";
  if (name === "CONTRACTCALL" || name === "CRYPTOAPPROVEALLOWANCE") return "treasury";
  if (setup && name !== "CONSENSUSCREATETOPIC") return "account_setup";
  return "other";
}

const SETUP_TYPES = new Set(["CONSENSUSCREATETOPIC", "TOKENASSOCIATE", "CRYPTOUPDATEACCOUNT", "CRYPTOCREATEACCOUNT"]);
// Fee-collection accounts also appear as credits on every transaction.
const FEE_ACCOUNTS = new Set(["0.0.800", "0.0.801", "0.0.802"]);

const LABELS: Record<string, string> = {
  CONSENSUSSUBMITMESSAGE: "HCS message",
  CONSENSUSCREATETOPIC: "HCS topic created",
  CONSENSUSUPDATETOPIC: "Topic updated",
  CRYPTOTRANSFER: "Transfer",
  TOKENASSOCIATE: "Token association",
  CRYPTOUPDATEACCOUNT: "Account update",
  CONTRACTCALL: "Contract call (swap)",
  CRYPTOAPPROVEALLOWANCE: "Token allowance",
};

// Mirror ids look like 0.0.5-1700000000-123456789; the SDK form is 0.0.5@1700000000.123456789.
// Nanos are padded to 9 digits and a `?scheduled` suffix is dropped, so every spelling of one id compares equal.
export const sdkTxId = (id: string): string =>
  id
    .trim()
    .replace(/\?.*$/, "")
    .replace(/^([^-@]+)-(\d+)-(\d+)$/, "$1@$2.$3")
    .replace(/^([^@]+)@(\d+)\.(\d+)$/, (_, acc: string, sec: string, nanos: string) => `${acc}@${sec}.${nanos.padStart(9, "0")}`);

const formatHbar = (tinybars: bigint): string => `${tinybars / 100_000_000n}.${String(tinybars % 100_000_000n).padStart(8, "0")}`;

type Transfer = { account?: string; amount?: number };
type MirrorTx = {
  transaction_id?: string;
  charged_tx_fee?: number;
  consensus_timestamp?: string;
  name?: string;
  entity_id?: string | null;
  transfers?: Transfer[];
  token_transfers?: unknown[];
};
type RawItem = { id: string; ts: string; name: string; fee: bigint; /** Setup label; undefined for operating gas. */ setup?: string; /** Label of an agent staking action. */ staking?: string; owner?: boolean };

// The one-tinybar transfer to 0.0.98 that activates a fresh account: no token movement, no other non-fee credit.
function isActivation(tx: MirrorTx): boolean {
  if (tx.name !== "CRYPTOTRANSFER" || (tx.token_transfers?.length ?? 0) > 0) return false;
  const credits = (tx.transfers ?? []).filter((t) => (t.amount ?? 0) > 0 && !(t.account && FEE_ACCOUNTS.has(t.account)));
  return credits.length === 1 && credits[0]!.account === "0.0.98" && credits[0]!.amount === 1;
}

export function createGasTracker(deps: GasTrackerDeps): GasTracker {
  const network = deps.network ?? "mainnet";
  const base = (deps.mirrorBase ?? MIRROR[network]).replace(/\/+$/, "");
  const rateBase = (deps.rateBase ?? deps.mirrorBase ?? MIRROR.mainnet).replace(/\/+$/, "");
  const doFetch = deps.fetchImpl ?? fetch;
  const ttl = deps.ttlMs ?? 5 * 60_000;
  const now = deps.now ?? Date.now;
  const maxPages = deps.maxPages ?? 50;
  const stakingLabel = (tx: MirrorTx, stakes: Map<string, number>): string | undefined => {
    if (tx.name !== "CRYPTOUPDATEACCOUNT" || !tx.transaction_id) return undefined;
    const node = stakes.get(sdkTxId(tx.transaction_id));
    return node === undefined ? undefined : `Staking (node ${node})`;
  };
  const payerPrefix = `${deps.account}-`;

  const setupLabel = (tx: MirrorTx): string | undefined => {
    switch (tx.name) {
      case "CONSENSUSCREATETOPIC":
        return tx.entity_id && tx.entity_id === deps.ledgerTopic ? "Ledger topic created" : tx.entity_id && tx.entity_id === deps.decisionsTopic ? "Decisions topic created" : "HCS topic created";
      case "TOKENASSOCIATE":
        return "USDC association";
      case "CRYPTOCREATEACCOUNT":
        return "Account created";
      case "CRYPTOUPDATEACCOUNT":
        return "Account update";
      case "CRYPTOTRANSFER":
        return isActivation(tx) ? "Account activation" : undefined;
      default:
        return undefined;
    }
  };

  let tinybars = 0n;
  let setupBars = 0n;
  let ownerBars = 0n;
  let lastTs: string | undefined;
  // The mirror can return empty pages that still link onwards; a capped refresh resumes from here.
  let resume: string | undefined;
  let usd: number | undefined;
  let hbar: string | undefined;
  let raw: RawItem[] = [];
  let detail: GasDetails | undefined;
  let count = 0;
  const catTotals = new Map<GasCategory["key"], { count: number; bars: bigint }>();
  let refreshedAt = -Infinity;
  let attemptedAt = -Infinity;
  let inFlight: Promise<void> | undefined;

  const getJson = async (url: string): Promise<any> => {
    const res = await doFetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`mirror node returned ${res.status} for ${url}`);
    return res.json();
  };

  const bump = (key: GasCategory["key"], dCount: number, dBars: bigint) => {
    const t = catTotals.get(key) ?? { count: 0, bars: 0n };
    catTotals.set(key, { count: t.count + dCount, bars: t.bars + dBars });
  };

  // Moves listed transactions that are newly owner-attributed out of the operating totals. Ownership can
  // appear after a fee was first counted (the row is published, or resolved, later).
  const reassign = (owned: Set<string>) => {
    for (const it of raw) {
      if (it.owner || !owned.has(sdkTxId(it.id))) continue;
      it.owner = true;
      tinybars -= it.fee;
      ownerBars += it.fee;
      if (it.setup) setupBars -= it.fee;
      if (it.fee > 0n) {
        bump(categoryOf(it.name, it.setup, !!it.staking), -1, -it.fee);
        bump("owner", 1, it.fee);
      }
    }
  };

  const refreshOnce = async () => {
    const rate = (await getJson(`${rateBase}/api/v1/network/exchangerate`))?.current_rate;
    const cents = Number(rate?.cent_equivalent);
    const hbars = Number(rate?.hbar_equivalent);
    if (!(cents > 0) || !(hbars > 0)) throw new Error("mirror node exchange rate is missing");
    const stakes = new Map([...(deps.stakeTxs?.() ?? new Map<string, number>())].map(([id, node]) => [sdkTxId(id), node]));
    const owned = new Set([...((await deps.ownerTxs?.()) ?? [])].map(sdkTxId));
    const since = lastTs ? `&timestamp=gt:${lastTs}` : "";
    let url: string | undefined = resume ?? `${base}/api/v1/transactions?account.id=${deps.account}&limit=100&order=asc${since}`;
    for (let page = 0; url && page < maxPages; page++) {
      const body = await getJson(url);
      let pageBars = 0n;
      let pageSetup = 0n;
      let pageTs = lastTs;
      const pageItems: RawItem[] = [];
      for (const tx of (body?.transactions ?? []) as MirrorTx[]) {
        if (tx.consensus_timestamp) pageTs = tx.consensus_timestamp;
        if (tx.transaction_id?.startsWith(payerPrefix) && Number.isSafeInteger(tx.charged_tx_fee)) {
          const fee = BigInt(tx.charged_tx_fee!);
          const staking = stakingLabel(tx, stakes);
          const setup = staking ? undefined : setupLabel(tx);
          pageBars += fee;
          if (setup) pageSetup += fee;
          pageItems.push({ id: tx.transaction_id, ts: tx.consensus_timestamp ?? "", name: tx.name ?? "", fee, setup, staking });
        }
      }
      // A page counts only once fully read, so a failure mid-way never double counts.
      tinybars += pageBars;
      setupBars += pageSetup;
      count += pageItems.length;
      for (const it of pageItems) {
        if (it.fee > 0n) {
          const key = categoryOf(it.name, it.setup, !!it.staking);
          const t = catTotals.get(key) ?? { count: 0, bars: 0n };
          catTotals.set(key, { count: t.count + 1, bars: t.bars + it.fee });
        }
      }
      raw.push(...pageItems);
      if (raw.length > MAX_ITEMS) raw = raw.slice(-MAX_ITEMS);
      lastTs = pageTs;
      reassign(owned);
      const next = body?.links?.next;
      url = typeof next === "string" && next ? (next.startsWith("http") ? next : `${base}${next}`) : undefined;
      resume = url;
    }
    const usdPerHbar = cents / hbars / 100;
    const toUsd = (bars: bigint) => Math.round((Number(bars) / 1e8) * usdPerHbar * 1e6) / 1e6;
    usd = Math.round((Number(tinybars) / 1e8) * usdPerHbar * 1e6) / 1e6;
    hbar = formatHbar(tinybars);
    detail = {
      totalHbar: hbar,
      totalUsd: usd,
      setupHbar: formatHbar(setupBars),
      setupUsd: toUsd(setupBars),
      operatingHbar: formatHbar(tinybars - setupBars),
      operatingUsd: toUsd(tinybars - setupBars),
      ownerHbar: formatHbar(ownerBars),
      ownerUsd: toUsd(ownerBars),
      count,
      truncated: count > raw.length,
      categories: CATEGORIES.flatMap(({ key, label }) => {
        const t = catTotals.get(key);
        return t && t.count > 0 ? [{ key, label, count: t.count, feeHbar: formatHbar(t.bars), feeUsd: toUsd(t.bars) }] : [];
      }),
      items: raw
        .map((r) => ({
          txId: sdkTxId(r.id),
          consensusTimestamp: new Date(Number(r.ts.split(".")[0]) * 1000 + Math.floor(Number(r.ts.split(".")[1] ?? 0) / 1e6)).toISOString(),
          type: r.name,
          label: r.setup ?? r.staking ?? LABELS[r.name] ?? r.name,
          feeHbar: formatHbar(r.fee),
          feeUsd: toUsd(r.fee),
          explorerUrl: `https://hashscan.io/${network}/transaction/${r.ts}`,
          setup: !!r.setup,
          owner: !!r.owner,
        }))
        .reverse(),
    };
    refreshedAt = now();
  };

  const refresh = () => {
    if (!inFlight) attemptedAt = now();
    inFlight ??= refreshOnce()
      .catch((err) => log.error(`[gas] mirror refresh failed: ${err instanceof Error ? err.message : "unknown error"}`))
      .finally(() => {
        inFlight = undefined;
      });
    return inFlight;
  };

  return {
    current: () => {
      // After a failure, retry at most once a minute.
      if (now() - refreshedAt >= ttl && now() - attemptedAt >= 60_000) void refresh();
      return usd;
    },
    currentHbar: () => {
      if (now() - refreshedAt >= ttl && now() - attemptedAt >= 60_000) void refresh();
      return hbar;
    },
    details: () => {
      if (now() - refreshedAt >= ttl && now() - attemptedAt >= 60_000) void refresh();
      return detail;
    },
    refresh,
  };
}
