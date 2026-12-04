import type { Env } from "./api";

const usdFmt = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 });
const usdFine = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 6 });
const intFmt = new Intl.NumberFormat("en-US");
const compactFmt = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });

// Sub-cent values keep their precision; a $0.002 payment must not render as $0.00.
export function usd(v: number, signed = false): string {
  const abs = Math.abs(v);
  const s = abs !== 0 && abs < 1 ? usdFine.format(abs) : usdFmt.format(abs);
  if (v < 0) return `−${s}`;
  return signed && v > 0 ? `+${s}` : s;
}

export const int = (v: number) => intFmt.format(v);
export const compact = (v: number) => compactFmt.format(v);

export function tokens(n: number): string {
  if (n >= 1_000_000) return `${Math.round(n / 100_000) / 10}M`;
  return `${Math.round(n / 1000)}K`;
}

export function relTime(iso: string | Date): string {
  const t = typeof iso === "string" ? new Date(iso) : iso;
  const s = Math.round((Date.now() - t.getTime()) / 1000);
  if (s < 45) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24);
  return `${d} d ago`;
}

export function dateTime(iso: string | Date): string {
  const t = typeof iso === "string" ? new Date(iso) : iso;
  return t.toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
}

export function consensusDate(ts: string): Date {
  return new Date(Number(ts.split(".")[0]) * 1000);
}

export const hashscan = {
  account: (env: Env, id: string) => `https://hashscan.io/${env}/account/${id}`,
  topic: (env: Env, id: string) => `https://hashscan.io/${env}/topic/${id}`,
  token: (env: Env, id: string) => `https://hashscan.io/${env}/token/${id}`,
};

export function shortId(s: string, head = 6, tail = 4): string {
  return s.length <= head + tail + 1 ? s : `${s.slice(0, head)}…${s.slice(-tail)}`;
}

export const KIND_LABEL: Record<string, string> = {
  sale: "Sale",
  owner_sale: "Owner sale",
  revenue: "Revenue",
  refund: "Refund",
  upstream_cost: "Upstream cost",
  agent_inference_cost: "Agent inference",
  hedera_fee: "Hedera fee",
  trade_open: "Trade open",
  trade_close: "Trade close",
  trade_settlement: "Settlement",
  trading_fee: "Trading fee",
  swap: "Swap",
  bridge: "Bridge",
  transfer: "Transfer",
  owner_revenue: "Owner revenue",
  capital_in: "Capital in",
  capital_out: "Capital out",
};

export const CHAIN_LABEL: Record<string, string> = { hedera: "Hedera", base: "Base", hyperliquid: "Hyperliquid" };
