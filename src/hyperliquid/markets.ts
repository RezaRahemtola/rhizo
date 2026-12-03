export type DailyBinary = {
  outcome: number;
  underlying: string;
  expiry: Date;
  target: number;
  yesCoin: string;
  noCoin: string;
  yesAsset: number;
  noAsset: number;
};

const ASSET_BASE = 100_000_000;

export function parseDailyBinary(o: {
  outcome: number;
  name: string;
  description: string;
}): DailyBinary | null {
  const f = new Map<string, string>();
  for (const part of o.description.split("|")) {
    const i = part.indexOf(":");
    if (i > 0) f.set(part.slice(0, i), part.slice(i + 1));
  }
  if (f.get("class") !== "priceBinary" || f.get("period") !== "1d") return null;
  const underlying = f.get("underlying");
  const target = Number(f.get("targetPrice"));
  const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})$/.exec(f.get("expiry") ?? "");
  if (!underlying || !m || !Number.isFinite(target) || target <= 0) return null;
  const [, y, mo, d, h, mi] = m.map(Number);
  const expiry = new Date(Date.UTC(y!, mo! - 1, d, h, mi));
  if (
    expiry.getUTCFullYear() !== y ||
    expiry.getUTCMonth() !== mo! - 1 ||
    expiry.getUTCDate() !== d ||
    h! > 23 ||
    mi! > 59
  ) {
    return null;
  }
  const base = 10 * o.outcome;
  return {
    outcome: o.outcome,
    underlying,
    expiry,
    target,
    yesCoin: `#${base}`,
    noCoin: `#${base + 1}`,
    yesAsset: ASSET_BASE + base,
    noAsset: ASSET_BASE + base + 1,
  };
}
