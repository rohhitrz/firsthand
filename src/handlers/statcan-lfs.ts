import { CMP_WORDS, round, type Cmp } from "../calc.ts";
import { fetchJson } from "../http.ts";
import { marketComparator, thresholdPercent, type Market } from "../markets.ts";
import type { Finding, Handler } from "./types.ts";

/**
 * Statistics Canada Labour Force Survey unemployment-rate markets ("a November 2026 unemployment
 * rate of ≥6.8%"). Source: the official series through StatCan's Web Data Service. The rate is
 * published to one decimal, so the question is how far it moves from last month's figure; the
 * chance comes from how often it has moved that far month to month over the past ten years.
 */

const WDS = "https://www150.statcan.gc.ca/t1/wds/rest";
/** Unemployment rate, Canada, both sexes, 15 years and over, seasonally adjusted (table 14-10-0287-01). */
export const VECTOR = 2062815;
export const TABLE_URL = "https://www150.statcan.gc.ca/t1/tbl1/en/tv.action?pid=1410028701";
const P_FLOOR = 0.03;
/** Months left out of the change history: the 2020-21 pandemic swings are not a guide to a normal month. */
const SKIP = (ym: string) => ym >= "2020-03" && ym <= "2021-12";

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

export interface LfsParams {
  cmp: Cmp;
  threshold: number;
  /** Reference month, "YYYY-MM". */
  month: string;
}

export function matchLfs(m: Pick<Market, "question"> & { resolutionCriteria?: string }): LfsParams | null {
  const q = m.question;
  if (!/\b(Statistics Canada|StatCan)\b/i.test(q) || !/\bunemployment rate\b/i.test(q)) return null;
  const threshold = thresholdPercent(m);
  const mo = new RegExp(`\\b(${MONTHS.join("|")})\\s+(20\\d\\d)\\b`, "i").exec(q);
  if (threshold === null || !mo) return null;
  const cmp = marketComparator(m);
  if (!cmp) return null;
  const month = `${mo[2]}-${String(MONTHS.indexOf(mo[1].toLowerCase()) + 1).padStart(2, "0")}`;
  return { cmp, threshold, month };
}

export interface MonthValue {
  month: string; // YYYY-MM
  value: number;
}

interface WdsPoint {
  refPer: string;
  value: number | null;
}
interface WdsData {
  status: string;
  object?: { vectorId: number; vectorDataPoint?: WdsPoint[] };
}

export function parseWds(body: unknown): MonthValue[] {
  const first = Array.isArray(body) ? (body[0] as WdsData) : null;
  if (!first || first.status !== "SUCCESS" || !first.object?.vectorDataPoint) throw new Error(`WDS answered ${first?.status ?? "no data"}`);
  return first.object.vectorDataPoint
    .filter((p) => typeof p.value === "number" && /^\d{4}-\d{2}/.test(p.refPer))
    .map((p) => ({ month: p.refPer.slice(0, 7), value: p.value as number }))
    .sort((a, b) => a.month.localeCompare(b.month));
}

const reported = (cmp: Cmp, v: number, t: number) => {
  const x = round(v, 1);
  return cmp === "gte" ? x >= t : cmp === "gt" ? x > t : cmp === "lte" ? x <= t : x < t;
};

export interface LfsModel {
  latest: MonthValue;
  published: MonthValue | null; // the target month, if already out
  changes: number[];
  hits: number;
  pYes: number;
}

/**
 * P(the target month meets the threshold) from the share of past month-to-month changes that
 * would carry the latest figure across it. Half-count smoothing keeps it off 0 and 1.
 */
export function lfsModel(p: LfsParams, series: MonthValue[]): LfsModel {
  if (series.length < 24) throw new Error(`Only ${series.length} months of the series`);
  const published = series.find((x) => x.month === p.month) ?? null;
  const before = series.filter((x) => x.month < p.month);
  const latest = published ?? before[before.length - 1];
  if (!latest) throw new Error(`No month before ${p.month} in the series`);
  const changes: number[] = [];
  for (let i = 1; i < before.length; i++) {
    if (SKIP(before[i].month) || SKIP(before[i - 1].month)) continue;
    changes.push(round(before[i].value - before[i - 1].value, 1));
  }
  const recent = changes.slice(-120);
  if (published) {
    const yes = reported(p.cmp, published.value, p.threshold);
    return { latest, published, changes: recent, hits: yes ? recent.length : 0, pYes: yes ? 1 - P_FLOOR : P_FLOOR };
  }
  // Steps from the latest month to the target (usually 1).
  const [ly, lm] = latest.month.split("-").map(Number);
  const [ty, tm] = p.month.split("-").map(Number);
  const steps = (ty - ly) * 12 + (tm - lm);
  if (steps !== 1) throw new Error(`The latest month is ${latest.month}; the model only looks one month ahead to ${p.month}`);
  const hits = recent.filter((c) => reported(p.cmp, latest.value + c, p.threshold)).length;
  const raw = (hits + 0.5) / (recent.length + 1);
  return { latest, published: null, changes: recent, hits, pYes: Math.min(1 - P_FLOOR, Math.max(P_FLOOR, raw)) };
}

export const statcanLfs: Handler<LfsParams> = {
  name: "statcan-lfs",
  match: matchLfs,
  async run(market, p): Promise<Finding> {
    const url = `${WDS}/getDataFromVectorsAndLatestNPeriods`;
    const body = await fetchJson<unknown>(url, {
      method: "POST",
      body: JSON.stringify([{ vectorId: VECTOR, latestN: 150 }]),
      headers: { "Content-Type": "application/json" },
    });
    const series = parseWds(body);
    // Guard against a wrong vector: the series title must be the national unemployment rate.
    const info = await fetchJson<{ status: string; object?: { SeriesTitleEn?: string } }[]>(`${WDS}/getSeriesInfoFromVector`, {
      method: "POST",
      body: JSON.stringify([{ vectorId: VECTOR }]),
      headers: { "Content-Type": "application/json" },
    });
    const title = info[0]?.object?.SeriesTitleEn ?? "";
    if (!/unemployment rate/i.test(title) || !/canada/i.test(title) || /\b(15 to 24|25 to 54|55 years|males|females|unadjusted)\b/i.test(title)) {
      throw new Error(`Vector ${VECTOR} is "${title}", not Canada's headline unemployment rate`);
    }
    const retrievedAt = new Date().toISOString();
    const m = lfsModel(p, series);
    const want = `${CMP_WORDS[p.cmp]} ${p.threshold}%`;

    const facts: string[] = [];
    const working: string[] = [];
    if (m.published) {
      facts.push(`Statistics Canada's Labour Force Survey series (${title}, vector v${VECTOR}) shows ${m.published.value}% for ${p.month}.`);
      working.push(`${p.month} is published: ${m.published.value}% is ${reported(p.cmp, m.published.value, p.threshold) ? "" : "not "}${want}.`);
    } else {
      const prev = series.filter((x) => x.month < m.latest.month).slice(-2);
      facts.push(
        `Statistics Canada's Labour Force Survey series (${title}, vector v${VECTOR}, read ${retrievedAt}) shows ${m.latest.value}% for ${m.latest.month}${prev.length ? `, after ${prev.map((x) => `${x.value}% in ${x.month}`).join(" and ")}` : ""}.`,
        `${p.month} needs a reported rate ${want}: a move of ${round(p.threshold - m.latest.value, 1) >= 0 ? "+" : ""}${round(p.threshold - m.latest.value, 1)} points or more from ${m.latest.month}${p.cmp === "lt" || p.cmp === "lte" ? " in the other direction" : ""}.`,
      );
      const dist = new Map<number, number>();
      for (const c of m.changes) dist.set(c, (dist.get(c) ?? 0) + 1);
      working.push(
        `Month-to-month changes over the last ${m.changes.length} months (pandemic months Mar 2020 to Dec 2021 left out): ${[...dist.entries()].sort((a, b) => a[0] - b[0]).map(([c, n]) => `${c >= 0 ? "+" : ""}${c}: ${n}`).join(", ")}.`,
        `${m.hits} of ${m.changes.length} of those changes would put ${m.latest.month}'s ${m.latest.value}% ${want} → P = (${m.hits} + 0.5) / (${m.changes.length} + 1) = ${round(m.pYes * 100)}%.`,
        `Model assumption: next month's change is drawn from the same spread as the last ten years' changes, with no trend.`,
      );
    }

    const csv = ["month,unemployment_rate_pct", ...series.map((x) => `${x.month},${x.value}`)].join("\n");
    return {
      pYes: m.pYes,
      facts,
      criterion: `Canada's ${p.month} unemployment rate (LFS, seasonally adjusted) versus ${p.threshold}%.`,
      working,
      sources: [
        { url: TABLE_URL, label: "Statistics Canada table 14-10-0287-01, Labour force characteristics", retrievedAt },
        { url, label: `Statistics Canada Web Data Service, vector v${VECTOR}`, retrievedAt },
      ],
      csv,
      csvName: `statcan-unemployment-${m.latest.month}.csv`,
      factKey: `lfs:${p.month}:${m.published ? "out" : `latest=${m.latest.month}`}`,
    };
  },
};
