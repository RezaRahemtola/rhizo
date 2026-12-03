const HOURS_PER_YEAR = 24 * 365;

// Sample standard deviation of log returns, annualized.
// Returns NaN for invalid input (non-positive interval, non-finite or non-positive closes).
export function realizedVolAnnual(closes: number[], intervalHours: number): number {
  if (!(intervalHours > 0) || !Number.isFinite(intervalHours)) return Number.NaN;
  if (closes.some((c) => !Number.isFinite(c) || c <= 0)) return Number.NaN;
  const r: number[] = [];
  for (let i = 1; i < closes.length; i++) r.push(Math.log(closes[i]! / closes[i - 1]!));
  if (r.length < 2) return 0;
  const mean = r.reduce((a, b) => a + b, 0) / r.length;
  const variance = r.reduce((a, b) => a + (b - mean) ** 2, 0) / (r.length - 1);
  return Math.sqrt(variance) * Math.sqrt(HOURS_PER_YEAR / intervalHours);
}

// Complementary error function, Chebyshev fit (Numerical Recipes erfccheb).
function erfc(x: number): number {
  const z = Math.abs(x);
  const t = 2 / (2 + z);
  const ty = 4 * t - 2;
  const cof = [
    -1.3026537197817094, 6.4196979235649026e-1, 1.9476473204185836e-2, -9.561514786808631e-3,
    -9.46595344482036e-4, 3.66839497852761e-4, 4.2523324806907e-5, -2.0278578112534e-5,
    -1.624290004647e-6, 1.303655835580e-6, 1.5626441722e-8, -8.5238095915e-8, 6.529054439e-9,
    5.059343495e-9, -9.91364156e-10, -2.27365122e-10, 9.6467911e-11, 2.394038e-12,
    -6.886027e-12, 8.94487e-13, 3.13092e-13, -1.12708e-13, 3.81e-16, 7.106e-15,
    -1.523e-15, -9.4e-17, 1.21e-16, -2.8e-17,
  ];
  let d = 0;
  let dd = 0;
  for (let j = cof.length - 1; j > 0; j--) {
    const tmp = d;
    d = ty * d - dd + cof[j]!;
    dd = tmp;
  }
  const res = t * Math.exp(-z * z + 0.5 * (cof[0]! + ty * d) - dd);
  return x >= 0 ? res : 2 - res;
}

function normalCdf(x: number): number {
  return 0.5 * erfc(-x / Math.SQRT2);
}

// P(price at expiry >= target) under lognormal, zero drift.
// Returns NaN for invalid input; callers must check isUsableProb before trading on it.
export function probAbove(spot: number, target: number, hours: number, sigmaAnnual: number): number {
  if (!(spot > 0) || !(target > 0) || !Number.isFinite(spot) || !Number.isFinite(target)) return Number.NaN;
  if (!(sigmaAnnual >= 0) || !Number.isFinite(sigmaAnnual) || Number.isNaN(hours)) return Number.NaN;
  if (hours <= 0) return spot >= target ? 1 : 0;
  const t = hours / HOURS_PER_YEAR;
  const s = sigmaAnnual * Math.sqrt(t);
  if (s === 0) return spot >= target ? 1 : 0;
  const d2 = (Math.log(spot / target) - (sigmaAnnual * sigmaAnnual * t) / 2) / s;
  return normalCdf(d2);
}

export function isUsableProb(p: number): boolean {
  return Number.isFinite(p) && p >= 0 && p <= 1;
}

export function edge(prob: number, side: "yes" | "no", bestAsk: number): number {
  if (!Number.isFinite(prob) || !Number.isFinite(bestAsk)) return Number.NaN;
  return (side === "yes" ? prob : 1 - prob) - bestAsk;
}
