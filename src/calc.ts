/** Plain, testable math. No I/O here. */

/** Standard normal CDF (Abramowitz & Stegun 7.1.26 via erf), accurate to ~1e-7. */
export function normCdf(z: number): number {
  const t = 1 / (1 + 0.3275911 * Math.abs(z) / Math.SQRT2);
  const y =
    1 -
    (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t) *
      Math.exp(-(z * z) / 2);
  return z >= 0 ? 0.5 * (1 + y) : 0.5 * (1 - y);
}

/** P(X >= x) for X ~ N(mean, sd). */
export function probAtLeast(x: number, mean: number, sd: number): number {
  if (sd <= 0) return mean >= x ? 1 : 0;
  return 1 - normCdf((x - mean) / sd);
}

/**
 * P(reported value >= threshold) when the report rounds to `step` (1 for whole degrees).
 * A true value of t - step/2 rounds up to t, so the real cut point is threshold - step/2.
 * NWS/ASOS rounding is half-up, which matches this boundary.
 */
export function probRoundedAtLeast(threshold: number, mean: number, sd: number, step = 1): number {
  return probAtLeast(threshold - step / 2, mean, sd);
}

/** P(reported value < threshold) for a value reported to `step` (e.g. a gauge in whole cm). */
export function probRoundedBelow(threshold: number, mean: number, sd: number, step = 1): number {
  return 1 - probRoundedAtLeast(threshold, mean, sd, step);
}

export type Cmp = "gte" | "gt" | "lte" | "lt";

/**
 * P(reported value <cmp> threshold) when the true value ~ N(mean, sd) and the report rounds
 * to the nearest `step` (half-up). Pass step = 0 for a continuous reading.
 */
export function probReported(cmp: Cmp, threshold: number, mean: number, sd: number, step = 1): number {
  const h = step / 2;
  switch (cmp) {
    case "gte":
      return probAtLeast(threshold - h, mean, sd);
    case "gt":
      return step === 0 ? probAtLeast(threshold, mean, sd) : probAtLeast(threshold + h, mean, sd);
    case "lte":
      return step === 0 ? 1 - probAtLeast(threshold, mean, sd) : 1 - probAtLeast(threshold + h, mean, sd);
    case "lt":
      return 1 - probAtLeast(threshold - h, mean, sd);
  }
}

export const CMP_WORDS: Record<Cmp, string> = {
  gte: "at or above",
  gt: "above",
  lte: "at or below",
  lt: "below",
};

export interface LinearFit {
  slope: number; // units per x-unit
  intercept: number;
  residualSd: number;
  n: number;
}

/** Ordinary least squares y = intercept + slope * x. */
export function linearFit(xs: number[], ys: number[]): LinearFit {
  const n = xs.length;
  if (n !== ys.length || n < 2) throw new Error("linearFit needs two or more paired points");
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let sxx = 0;
  let sxy = 0;
  for (let i = 0; i < n; i++) {
    sxx += (xs[i] - mx) ** 2;
    sxy += (xs[i] - mx) * (ys[i] - my);
  }
  const slope = sxx === 0 ? 0 : sxy / sxx;
  const intercept = my - slope * mx;
  let sse = 0;
  for (let i = 0; i < n; i++) sse += (ys[i] - (intercept + slope * xs[i])) ** 2;
  const residualSd = n > 2 ? Math.sqrt(sse / (n - 2)) : 0;
  return { slope, intercept, residualSd, n };
}

/**
 * Spread of a forecast error that grows with lead time: sd = base + perDay * days, floored at `min`.
 * Simple and explicit so the working can be shown in the note.
 */
export function horizonSd(base: number, perDay: number, leadDays: number, min = base): number {
  return Math.max(min, base + perDay * Math.max(0, leadDays));
}

export interface Point {
  t: Date;
  v: number;
}

/** Linear interpolation of a time series at `at`; null outside its range. */
export function valueAt(series: Point[], at: Date): number | null {
  const x = at.getTime();
  const s = [...series].sort((a, b) => a.t.getTime() - b.t.getTime());
  for (let i = 0; i < s.length; i++) {
    const ti = s[i].t.getTime();
    if (ti === x) return s[i].v;
    if (ti > x) {
      if (i === 0) return null;
      const a = s[i - 1];
      const f = (x - a.t.getTime()) / (ti - a.t.getTime());
      return a.v + f * (s[i].v - a.v);
    }
  }
  return null;
}

/**
 * Change expected from a trend that fades out: slope × τ × (1 − e^(−h/τ)).
 * Rivers recede and rise in waves; carrying a straight line for days overshoots.
 */
export function dampedChange(slopePerHour: number, hoursAhead: number, tauHours: number): number {
  return slopePerHour * tauHours * (1 - Math.exp(-Math.max(0, hoursAhead) / tauHours));
}

export const cToF = (c: number): number => (c * 9) / 5 + 32;
export const fToC = (f: number): number => ((f - 32) * 5) / 9;

export const clamp01 = (p: number): number => Math.min(0.99, Math.max(0.01, p));

export function round(x: number, digits = 1): number {
  const f = 10 ** digits;
  return Math.round(x * f) / f;
}

/** Hours between two instants. */
export function hoursBetween(a: Date, b: Date): number {
  return (b.getTime() - a.getTime()) / 3_600_000;
}
