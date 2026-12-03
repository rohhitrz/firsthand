import { CMP_WORDS, probReported, round, type Cmp } from "../calc.ts";
import { fetchJson, fetchText } from "../http.ts";
import { marketComparator, type Market } from "../markets.ts";
import { NotYet, type Finding, type Handler } from "./types.ts";

/**
 * Geomagnetic storm markets on the NOAA planetary K-index (Kp), e.g. "Kp 5 or higher between
 * Dec 5 and Dec 10". Sources: SWPC's 3-hourly Kp series (observed, estimated and the 3-day
 * forecast) and, for days past that, the 27-day outlook's largest Kp per day.
 */

const SWPC = "https://services.swpc.noaa.gov";
export const KP_SERIES_URL = `${SWPC}/products/noaa-planetary-k-index-forecast.json`;
export const OUTLOOK_URL = `${SWPC}/text/27-day-outlook.txt`;
const P_FLOOR = 0.03;
/** Error of a forecast daily-maximum Kp, in Kp units: the 3-day forecast and the 27-day outlook. */
export const SD_FORECAST = 1.0;
export const SD_OUTLOOK = 1.3;

const MONTHS: Record<string, number> = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

export interface KpParams {
  cmp: Cmp;
  threshold: number;
  /**
   * Whether the market pins the threshold to a decimal value (e.g. "5.00"), so a 5- reading
   * (4.67 in SWPC's series) plainly does not count. A bare "Kp 5" leaves that open.
   */
  exact: boolean;
  /** Whole UTC days, inclusive: [start, end). */
  start: Date;
  end: Date;
}

/** "between Dec 5 and Dec 10, 2026", "Dec 5–10, 2026", "from December 5 to December 10, 2026". */
export function parseDayRange(text: string): { start: Date; end: Date } | null {
  const year = /\b(20\d\d)\b/.exec(text)?.[1];
  if (!year) return null;
  const mon = "(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\\.?";
  const two = new RegExp(`\\b${mon}\\s+(\\d{1,2})(?:,?\\s*20\\d\\d)?\\s*(?:and|to|through|until|-|–|—)\\s*${mon}\\s+(\\d{1,2})\\b`, "i").exec(text);
  const one = new RegExp(`\\b${mon}\\s+(\\d{1,2})\\s*(?:-|–|—|to|through)\\s*(\\d{1,2})\\b`, "i").exec(text);
  let m1: number, d1: number, m2: number, d2: number;
  if (two) {
    [m1, d1, m2, d2] = [MONTHS[two[1].slice(0, 3).toLowerCase()], Number(two[2]), MONTHS[two[3].slice(0, 3).toLowerCase()], Number(two[4])];
  } else if (one) {
    [m1, d1, m2, d2] = [MONTHS[one[1].slice(0, 3).toLowerCase()], Number(one[2]), MONTHS[one[1].slice(0, 3).toLowerCase()], Number(one[3])];
  } else return null;
  const y = Number(year);
  const start = new Date(Date.UTC(y, m1, d1));
  const endYear = m2 < m1 ? y + 1 : y;
  const end = new Date(Date.UTC(endYear, m2, d2 + 1));
  if (end.getTime() <= start.getTime()) return null;
  return { start, end };
}

export function matchKp(m: Pick<Market, "question"> & { resolutionCriteria?: string; dataSources?: string[] }): KpParams | null {
  const q = m.question;
  if (!/\b(Kp|K-index|K index|planetary K)\b/i.test(q)) return null;
  const t = /\bKp\s*(?:index\s*)?(?:of\s*|=\s*)?(\d(?:\.\d+)?)/i.exec(q) ?? /(\d(?:\.\d+)?)\s*or\s*(?:higher|above|more)/i.exec(q);
  if (!t) return null;
  const range = parseDayRange(q);
  if (!range) return null;
  const cmp = marketComparator(m) ?? (/\b(reach|reaches|hit|hits)\b/i.test(q) ? "gte" : null);
  if (!cmp || cmp === "lt" || cmp === "lte") return null; // only "will a storm happen" markets
  const threshold = Number(t[1]);
  // Exact only when the threshold itself is written with decimals, in the question or the criteria.
  const pinned = new RegExp(`(?<![\\d.])${Math.trunc(threshold)}\\.0{1,2}(?!\\d)`);
  const exact = /\.\d/.test(t[1]) || (Number.isInteger(threshold) && pinned.test(m.resolutionCriteria ?? ""));
  return { cmp, threshold, exact, ...range };
}

// ---------- parsing ----------

export interface KpRow {
  t: Date; // start of the 3-hour block, UTC
  kp: number;
  kind: "observed" | "estimated" | "predicted";
}

/** The SWPC Kp series, as an array of arrays with a header row or as an array of objects. */
export function parseKpSeries(body: unknown): KpRow[] {
  if (!Array.isArray(body) || body.length === 0) throw new Error("Kp series is not a list");
  let rows: Record<string, unknown>[];
  if (Array.isArray(body[0])) {
    const header = (body[0] as unknown[]).map((h) => String(h).toLowerCase());
    rows = body.slice(1).map((r) => Object.fromEntries(header.map((h, i) => [h, (r as unknown[])[i]])));
  } else {
    rows = (body as Record<string, unknown>[]).map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k.toLowerCase(), v])));
  }
  const out: KpRow[] = [];
  for (const r of rows) {
    const kp = Number(r.kp);
    const tag = String(r.time_tag ?? "");
    const t = new Date(/Z|[+-]\d\d:?\d\d$/.test(tag) ? tag : `${tag.replace(" ", "T")}Z`);
    const kind = String(r.observed ?? "").toLowerCase();
    if (!Number.isFinite(kp) || Number.isNaN(t.getTime())) continue;
    if (kind !== "observed" && kind !== "estimated" && kind !== "predicted") continue;
    out.push({ t, kp, kind });
  }
  return out.sort((a, b) => a.t.getTime() - b.t.getTime());
}

export interface OutlookDay {
  day: Date;
  largestKp: number;
}

/** The 27-day outlook table: "2026 Dec 05     140          8          3". */
export function parseOutlook(text: string): { issued: string | null; days: OutlookDay[] } {
  const issued = /^:Issued:\s*(.+)$/m.exec(text)?.[1].trim() ?? null;
  const days: OutlookDay[] = [];
  for (const m of text.matchAll(/^(\d{4})\s+([A-Z][a-z]{2})\s+(\d{1,2})\s+\d+\s+\d+\s+(\d+)\s*$/gm)) {
    const mon = MONTHS[m[2].toLowerCase()];
    if (mon === undefined) continue;
    days.push({ day: new Date(Date.UTC(Number(m[1]), mon, Number(m[3]))), largestKp: Number(m[4]) });
  }
  return { issued, days };
}

// ---------- model ----------

export interface KpDay {
  day: string; // YYYY-MM-DD
  source: "observed" | "forecast" | "outlook" | "none";
  maxKp: number | null;
  p: number;
}

export interface KpModel {
  days: KpDay[];
  alreadyHit: boolean;
  pYes: number;
  headline: number | null; // the highest Kp seen or forecast in the window
}

const DAY = 86_400_000;

/**
 * P(at least one 3-hour Kp in the window meets the threshold). Each day uses the best source
 * that covers it: observed/estimated values, then the 3-day forecast, then the 27-day outlook.
 * Days are treated as independent.
 */
export function kpModel(p: KpParams, series: KpRow[], outlook: OutlookDay[], now: Date): KpModel {
  const days: KpDay[] = [];
  let alreadyHit = false;
  for (let t = p.start.getTime(); t < p.end.getTime(); t += DAY) {
    const label = new Date(t).toISOString().slice(0, 10);
    const inDay = series.filter((r) => r.t.getTime() >= t && r.t.getTime() < t + DAY);
    const seen = inDay.filter((r) => r.kind !== "predicted");
    const ahead = inDay.filter((r) => r.kind === "predicted");
    const seenMax = seen.length ? Math.max(...seen.map((r) => r.kp)) : null;
    if (seenMax !== null && (p.cmp === "gte" ? seenMax >= p.threshold : seenMax > p.threshold)) {
      alreadyHit = true;
      days.push({ day: label, source: "observed", maxKp: seenMax, p: 1 });
      continue;
    }
    const dayOver = t + DAY <= now.getTime();
    if (dayOver) {
      // A past day is scored calm only on a full day of readings (8 three-hour values).
      if (seen.length < 8) throw new Error(`Only ${seen.length} of 8 Kp readings for ${label}, a day already over; the series no longer covers it`);
      days.push({ day: label, source: "observed", maxKp: seenMax, p: 0 });
      continue;
    }
    const aheadMax = ahead.length ? Math.max(...ahead.map((r) => r.kp)) : null;
    if (aheadMax !== null) {
      const best = Math.max(aheadMax, seenMax ?? -1);
      days.push({ day: label, source: "forecast", maxKp: best, p: probReported(p.cmp, p.threshold, best, SD_FORECAST, 0) });
      continue;
    }
    const o = outlook.find((d) => d.day.getTime() === t);
    if (o) {
      days.push({ day: label, source: "outlook", maxKp: o.largestKp, p: probReported(p.cmp, p.threshold, o.largestKp, SD_OUTLOOK, 0) });
      continue;
    }
    days.push({ day: label, source: "none", maxKp: null, p: NaN });
  }
  const missing = days.filter((d) => d.source === "none");
  if (missing.length) {
    const lastCovered = Math.max(0, ...outlook.map((d) => d.day.getTime()), ...series.map((r) => r.t.getTime()));
    const msg = `No Kp forecast or outlook covers ${missing.map((d) => d.day).join(", ")}`;
    // Waiting helps only for days past the end of what SWPC has published so far.
    if (missing.every((d) => Date.parse(`${d.day}T00:00:00Z`) > lastCovered)) throw new NotYet(`${msg} yet`);
    throw new Error(msg);
  }
  const raw = alreadyHit ? 1 : 1 - days.reduce((acc, d) => acc * (1 - d.p), 1);
  const pYes = Math.min(1 - P_FLOOR, Math.max(P_FLOOR, raw));
  const known = days.map((d) => d.maxKp).filter((x): x is number => x !== null);
  return { days, alreadyHit, pYes, headline: known.length ? Math.max(...known) : null };
}

export const swpcKp: Handler<KpParams> = {
  name: "swpc-kp",
  match: matchKp,
  async run(market, p, now): Promise<Finding> {
    const series = parseKpSeries(await fetchJson<unknown>(KP_SERIES_URL));
    let outlook: { issued: string | null; days: OutlookDay[] } = { issued: null, days: [] };
    try {
      outlook = parseOutlook(await fetchText(OUTLOOK_URL));
    } catch {
      // the outlook only matters for days past the 3-day forecast; kpModel says if one is missing
    }
    const retrievedAt = new Date().toISOString();
    const m = kpModel(p, series, outlook.days, now);
    const firstPredicted = series.find((r) => r.kind === "predicted")?.t.toISOString() ?? "none";
    const lastSeen = [...series].reverse().find((r) => r.kind !== "predicted");
    const window = `${p.start.toISOString().slice(0, 10)} to ${new Date(p.end.getTime() - DAY).toISOString().slice(0, 10)} (UTC days)`;
    const want = `Kp ${CMP_WORDS[p.cmp]} ${p.threshold}`;

    const facts: string[] = [];
    if (m.alreadyHit) {
      const hit = m.days.find((d) => d.p === 1)!;
      facts.push(`SWPC's planetary K-index series shows Kp ${hit.maxKp} on ${hit.day}, inside the window ${window}.`);
    } else {
      const fc = m.days.filter((d) => d.source === "forecast");
      const ol = m.days.filter((d) => d.source === "outlook");
      if (fc.length) facts.push(`SWPC's 3-day Kp forecast (read ${retrievedAt}) has a highest 3-hour Kp of ${fc.map((d) => `${d.maxKp} on ${d.day}`).join(", ")}.`);
      if (ol.length) facts.push(`SWPC's 27-day outlook (issued ${outlook.issued ?? "date not given"}) lists a largest daily Kp of ${ol.map((d) => `${d.maxKp} on ${d.day}`).join(", ")}.`);
      if (lastSeen) facts.push(`Latest measured value: Kp ${lastSeen.kp} for the block starting ${lastSeen.t.toISOString()} (${lastSeen.kind}).`);
    }
    const working = [
      `Window: ${window}; the market asks whether any 3-hour Kp is ${CMP_WORDS[p.cmp]} ${p.threshold}.`,
      ...m.days.map((d) => `${d.day}: ${d.source}${d.maxKp !== null ? `, highest Kp ${d.maxKp}` : ""} → P(day reaches it) = ${round(d.p * 100)}%.`),
      `Model assumption: a forecast daily maximum is off by a normal error with sd ${SD_FORECAST} Kp (3-day forecast) or ${SD_OUTLOOK} Kp (27-day outlook); the series' thirds (5- = 4.67) are compared as written.`,
      `Model assumption: days are independent, so P(any day) = 1 − Π(1 − P(day)) = ${round(m.pYes * 100)}%${m.pYes === P_FLOOR || m.pYes === 1 - P_FLOOR ? ` (capped at ${P_FLOOR * 100}–${100 - P_FLOOR * 100}%)` : ""}.`,
    ];
    const csv = [
      "time_utc,kp,kind",
      ...series.filter((r) => r.t.getTime() >= p.start.getTime() - 2 * DAY && r.t.getTime() < p.end.getTime()).map((r) => `${r.t.toISOString()},${r.kp},${r.kind}`),
      ...outlook.days.filter((d) => d.day.getTime() >= p.start.getTime() && d.day.getTime() < p.end.getTime()).map((d) => `${d.day.toISOString()},${d.largestKp},outlook_daily_max`),
    ].join("\n");

    return {
      pYes: m.pYes,
      facts,
      criterion: `Whether the NOAA planetary K-index reaches ${want} at any time in ${window}.`,
      working,
      sources: [
        { url: KP_SERIES_URL, label: "NOAA SWPC planetary K-index, observed and 3-day forecast", retrievedAt },
        { url: OUTLOOK_URL, label: "NOAA SWPC 27-day outlook", retrievedAt, publishedAt: outlook.issued },
      ],
      csv,
      csvName: `swpc-kp-${p.start.toISOString().slice(0, 10)}.csv`,
      factKey: `kp:${p.start.toISOString().slice(0, 10)}:${m.alreadyHit ? "hit" : `fc=${firstPredicted}:ol=${outlook.issued ?? "none"}`}`,
      value: m.alreadyHit ? 9 : (m.headline ?? undefined),
      minChange: 1,
      // A reading at or above the threshold counts whichever way a "5-" is read.
      hold: p.exact || m.alreadyHit
        ? undefined
        : `the market says Kp ${p.threshold} without decimals and its criteria don't say whether a ${p.threshold}- reading (${round(p.threshold - 1 / 3, 2)} in SWPC's series) counts`,
    };
  },
};
