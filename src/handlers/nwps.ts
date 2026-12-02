import { CMP_WORDS, horizonSd, probReported, round, valueAt, type Cmp, type Point } from "../calc.ts";
import { fetchJson } from "../http.ts";
import { marketComparator, parseDateWords, parseUtcTime, yesLabel, type Market } from "../markets.ts";
import type { Finding, Handler } from "./types.ts";

/**
 * US river gauges with an official NWS river forecast (National Water Prediction Service),
 * e.g. the Ohio River at Cairo, IL (CIRI2). Source: api.water.noaa.gov/nwps/v1 stageflow.
 */

const API = "https://api.water.noaa.gov/nwps/v1";
const P_FLOOR = 0.03;

/** Gauges we can name without a gauge link, with their local standard time offset (US river days are local). */
const KNOWN: Record<string, { lid: string; stdOffset: number }> = {
  cairo: { lid: "CIRI2", stdOffset: -6 },
};
const STD_OFFSET: Record<string, number> = Object.fromEntries(Object.values(KNOWN).map((k) => [k.lid, k.stdOffset]));

export interface NwpsParams {
  lid: string;
  cmp: Cmp;
  thresholdFt: number;
  /** "at": the stage at one instant; "max"/"min": the highest/lowest stage over the day. */
  mode: "at" | "max" | "min";
  /** The instant for "at"; for "max"/"min", the start of the day (local standard midnight unless the market says UTC). */
  target: Date;
  /** How the day is counted, for the note: "UTC" or e.g. "UTC-6 (local standard time)". */
  dayZone: string;
}

type NwpsMarket = Pick<Market, "question" | "dataSources"> & { resolutionCriteria?: string };

/**
 * Reads whether the market settles on one reading or on the day's extreme.
 * A stated time means one reading; reach / exceed / crest / at any time means the day's highest;
 * lowest / minimum means the day's lowest. Anything else is unclear and returns null.
 */
export function nwpsMode(m: NwpsMarket): { mode: NwpsParams["mode"]; minutes: number | null } | null {
  const criteria = m.resolutionCriteria ?? "";
  const label = yesLabel(criteria) ?? "";
  const atCriteria = /\bat (\d{1,2}:\d{2}\s*UTC)\b/i.exec(criteria);
  const minutes = parseUtcTime(m.question) ?? (atCriteria ? parseUtcTime(atCriteria[1]) : null);
  if (minutes !== null) return { mode: "at", minutes };
  const text = `${m.question} ${label} ${criteria}`;
  if (/\b(reach|reaches|reached|exceed|exceeds|exceeded|crest|crests|crested|peak|peaks|highest|maximum|at any (time|point))\b/i.test(text)) return { mode: "max", minutes: null };
  if (/\b(lowest|minimum)\b/i.test(text)) return { mode: "min", minutes: null };
  return null;
}

export function matchNwps(m: NwpsMarket): NwpsParams | null {
  const blob = [m.question, ...m.dataSources].join(" ");
  const fromSource = /(?:gauges\/|gage=|gauge\/)([A-Za-z]{4}\d)\b/i.exec(blob)?.[1];
  const q = m.question.toLowerCase();
  // A place name alone is not enough: the market must also list NWPS or the gauge id as a source.
  const knownKey = Object.keys(KNOWN).find(
    (k) => new RegExp(`\\b${k}\\b`).test(q) && m.dataSources.some((u) => /water\.noaa\.gov/i.test(u) || u.toUpperCase().includes(KNOWN[k].lid)),
  );
  const lid = (fromSource ?? (knownKey ? KNOWN[knownKey].lid : undefined))?.toUpperCase();
  if (!lid) return null;
  if (!/\b(river|stage|gauge|gage|crest)\b/i.test(m.question)) return null;
  const t = /(\d+(?:\.\d+)?)\s*(?:ft|feet|foot)\b/i.exec(m.question);
  const d = parseDateWords(m.question);
  if (!t || !d) return null;
  const cmp = marketComparator(m);
  if (!cmp) return null;
  const how = nwpsMode(m);
  if (!how) return null;
  if (how.mode === "at") {
    return { lid, cmp, thresholdFt: Number(t[1]), mode: "at", target: new Date(Date.UTC(d.y, d.m, d.d, 0, how.minutes!)), dayZone: "UTC" };
  }
  const utcDay = /\b(UTC|GMT)\b/.test(m.question);
  const stdOffset = utcDay ? 0 : STD_OFFSET[lid];
  if (stdOffset === undefined) return null; // we do not know this gauge's local day
  const dayZone = utcDay ? "UTC" : `UTC${stdOffset} (local standard time)`;
  return { lid, cmp, thresholdFt: Number(t[1]), mode: how.mode, target: new Date(Date.UTC(d.y, d.m, d.d, -stdOffset, 0)), dayZone };
}

interface SeriesPoint {
  validTime: string;
  primary: number;
}
interface StageFlow {
  observed?: { issuedTime?: string; primaryUnits?: string; data?: SeriesPoint[] };
  forecast?: { issuedTime?: string; primaryUnits?: string; data?: SeriesPoint[] };
}

export function seriesPoints(data: SeriesPoint[] | undefined): Point[] {
  return (data ?? [])
    .filter((x) => Number.isFinite(x.primary) && x.primary > -900)
    .map((x) => ({ t: new Date(x.validTime), v: x.primary }))
    .sort((a, b) => a.t.getTime() - b.t.getTime());
}

export interface NwpsModel {
  meanFt: number;
  sdFt: number;
  leadDays: number;
  beyondForecast: boolean;
  pYes: number;
  hold?: string;
}

/** Past the forecast's end we only carry its last value; beyond this many days that is too weak to send. */
export const BEYOND_FORECAST_MAX_DAYS = 2;

/** Expected stage from the official forecast; past its end, hold the last value with a wider spread. */
export function nwpsModel(p: NwpsParams, forecast: Point[], now: Date): NwpsModel {
  if (forecast.length === 0) throw new Error("No forecast points");
  const last = forecast[forecast.length - 1];
  let mean: number;
  let beyondForecast = false;
  if (p.mode === "at") {
    const v = valueAt(forecast, p.target);
    if (v === null) {
      beyondForecast = p.target.getTime() > last.t.getTime();
      if (!beyondForecast) throw new Error("Target is before the forecast starts");
      mean = last.v;
    } else mean = v;
  } else {
    const end = p.target.getTime() + 86_400_000;
    const inDay = forecast.filter((x) => x.t.getTime() >= p.target.getTime() && x.t.getTime() < end);
    if (inDay.length === 0) {
      beyondForecast = p.target.getTime() > last.t.getTime();
      if (!beyondForecast) throw new Error("Forecast has no points on the target day");
      mean = last.v;
    } else mean = (p.mode === "max" ? Math.max : Math.min)(...inDay.map((x) => x.v));
  }
  const leadDays = Math.max(0, (p.target.getTime() - now.getTime()) / 86_400_000);
  const extraDays = beyondForecast ? (p.target.getTime() - last.t.getTime()) / 86_400_000 : 0;
  const sdFt = horizonSd(0.4, 0.3, leadDays) + 0.5 * extraDays;
  const raw = probReported(p.cmp, p.thresholdFt, mean, sdFt, 0.01);
  const pYes = Math.min(1 - P_FLOOR, Math.max(P_FLOOR, raw));
  const hold = extraDays > BEYOND_FORECAST_MAX_DAYS ? `the target is ${round(extraDays, 1)} days past the end of the official forecast` : undefined;
  return { meanFt: mean, sdFt, leadDays, beyondForecast, pYes, hold };
}

export const nwps: Handler<NwpsParams> = {
  name: "nwps",
  match: matchNwps,
  async run(market, p, now): Promise<Finding> {
    const url = `${API}/gauges/${p.lid}/stageflow`;
    const sf = await fetchJson<StageFlow>(url);
    const retrievedAt = new Date().toISOString();
    if (sf.forecast?.primaryUnits && !/^ft$/i.test(sf.forecast.primaryUnits)) throw new Error(`Unexpected unit ${sf.forecast.primaryUnits}`);
    const observed = seriesPoints(sf.observed?.data);
    const forecast = seriesPoints(sf.forecast?.data);
    const m = nwpsModel(p, forecast, now);

    const issued = sf.forecast?.issuedTime ?? null;
    const lastObs = observed[observed.length - 1];
    const peak = forecast.reduce((a, b) => (b.v > a.v ? b : a), forecast[0]);
    const day = p.target.toISOString().slice(0, 10);
    const what = p.mode === "at" ? `the stage at ${p.target.toISOString()}` : `the ${p.mode === "max" ? "highest" : "lowest"} stage on ${day}, counted ${p.dayZone} (${p.target.toISOString()} to ${new Date(p.target.getTime() + 86_400_000).toISOString()})`;

    const facts = [
      `The official NWS river forecast for ${p.lid} (issued ${issued ?? "time not given"}) gives ${round(m.meanFt, 2)} ft for ${what}${m.beyondForecast ? `, holding its last value (${forecast[forecast.length - 1].t.toISOString()}) since the forecast ends before the target` : ""}.`,
      `${lastObs ? `Latest observed stage: ${lastObs.v} ft at ${lastObs.t.toISOString()}. ` : ""}Forecast peak in the published run: ${peak.v} ft at ${peak.t.toISOString()}.`,
    ];
    const working = [
      `Threshold: ${what} ${CMP_WORDS[p.cmp]} ${p.thresholdFt} ft.`,
      `Expected stage: ${round(m.meanFt, 2)} ft (forecast${p.mode === "at" ? ", linearly interpolated between forecast points" : ` ${p.mode} over the day`}).`,
      `Model assumption: forecast error is normal with sd = 0.4 + 0.3 × lead${m.beyondForecast ? " + 0.5 per day past the forecast end" : ""}; at ${round(m.leadDays, 2)} days lead that is ${round(m.sdFt, 2)} ft.`,
      `P(${CMP_WORDS[p.cmp]} ${p.thresholdFt} ft) = ${round(m.pYes * 100)}%${m.pYes === P_FLOOR || m.pYes === 1 - P_FLOOR ? ` (model assumption: capped at ${P_FLOOR * 100}–${100 - P_FLOOR * 100}%)` : ""}.`,
    ];
    const csv = [
      "series,time_utc,stage_ft",
      ...observed.slice(-48).map((x) => `observed,${x.t.toISOString()},${x.v}`),
      ...forecast.map((x) => `forecast,${x.t.toISOString()},${x.v}`),
    ].join("\n");

    return {
      pYes: m.pYes,
      facts,
      criterion: `${what[0].toUpperCase()}${what.slice(1)} at ${p.lid} versus ${p.thresholdFt} ft.`,
      working,
      sources: [
        { url, label: `NWS National Water Prediction Service, ${p.lid} stage forecast`, retrievedAt, publishedAt: issued },
        { url: `https://water.noaa.gov/gauges/${p.lid.toLowerCase()}`, label: `NWPS gauge page ${p.lid}`, retrievedAt },
      ],
      csv,
      csvName: `nwps-${p.lid.toLowerCase()}-${(issued ?? retrievedAt).slice(0, 13)}.csv`,
      factKey: `nwps:${p.lid}:${issued ?? retrievedAt.slice(0, 13)}:${p.mode}:${day}`,
      value: round(m.meanFt, 2),
      minChange: 0.5,
      hold: m.hold,
    };
  },
};
