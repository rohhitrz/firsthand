import { CMP_WORDS, horizonSd, probReported, round, valueAt, type Cmp, type Point } from "../calc.ts";
import { fetchJson } from "../http.ts";
import { parseComparator, parseDateWords, parseUtcTime, type Market } from "../markets.ts";
import type { Finding, Handler } from "./types.ts";

/**
 * US river gauges with an official NWS river forecast (National Water Prediction Service),
 * e.g. the Ohio River at Cairo, IL (CIRI2). Source: api.water.noaa.gov/nwps/v1 stageflow.
 */

const API = "https://api.water.noaa.gov/nwps/v1";
const P_FLOOR = 0.03;

const KNOWN: Record<string, string> = {
  cairo: "CIRI2",
};

export interface NwpsParams {
  lid: string;
  cmp: Cmp;
  thresholdFt: number;
  /** "at": the stage at one instant; "max"/"min": the highest/lowest stage over the day. */
  mode: "at" | "max" | "min";
  target: Date; // the instant, or the start of the UTC day for max/min
}

export function matchNwps(m: Pick<Market, "question" | "dataSources">): NwpsParams | null {
  const blob = [m.question, ...m.dataSources].join(" ");
  const fromSource = /(?:gauges\/|gage=|gauge\/)([A-Za-z]{4}\d)\b/i.exec(blob)?.[1];
  const q = m.question.toLowerCase();
  const knownKey = Object.keys(KNOWN).find((k) => q.includes(k));
  const lid = (fromSource ?? (knownKey ? KNOWN[knownKey] : undefined))?.toUpperCase();
  if (!lid) return null;
  if (!/(river|stage|gauge|gage|crest)/i.test(m.question)) return null;
  const t = /(\d+(?:\.\d+)?)\s*(?:ft|feet|foot)\b/i.exec(m.question);
  const d = parseDateWords(m.question);
  if (!t || !d) return null;
  const cmp = parseComparator(m.question.slice(Math.max(0, t.index - 30)));
  if (!cmp) return null;
  const mins = parseUtcTime(m.question);
  const mode: NwpsParams["mode"] = mins !== null ? "at" : /(crest|peak|highest|maximum|at any (time|point))/i.test(m.question) ? "max" : /(lowest|minimum)/i.test(m.question) ? "min" : "at";
  const target = new Date(Date.UTC(d.y, d.m, d.d, 0, mins ?? (mode === "at" ? 12 * 60 : 0)));
  return { lid, cmp, thresholdFt: Number(t[1]), mode, target };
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
}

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
  return { meanFt: mean, sdFt, leadDays, beyondForecast, pYes };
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
    const what = p.mode === "at" ? `the stage at ${p.target.toISOString()}` : `the ${p.mode === "max" ? "highest" : "lowest"} stage on ${day} (UTC)`;

    const facts = [
      `The official NWS river forecast for ${p.lid} (issued ${issued ?? "time not given"}) gives ${round(m.meanFt, 2)} ft for ${what}${m.beyondForecast ? `, holding its last value (${forecast[forecast.length - 1].t.toISOString()}) since the forecast ends before the target` : ""}.`,
      `${lastObs ? `Latest observed stage: ${lastObs.v} ft at ${lastObs.t.toISOString()}. ` : ""}Forecast peak in the published run: ${peak.v} ft at ${peak.t.toISOString()}.`,
    ];
    const working = [
      `Threshold: ${what} ${CMP_WORDS[p.cmp]} ${p.thresholdFt} ft.`,
      `Expected stage: ${round(m.meanFt, 2)} ft (forecast${p.mode === "at" ? ", linearly interpolated between forecast points" : ` ${p.mode} over the day`}).`,
      `Spread at ${round(m.leadDays, 2)} days lead: sd = 0.4 + 0.3 × lead${m.beyondForecast ? " + 0.5 per day past the forecast end" : ""} = ${round(m.sdFt, 2)} ft (normal).`,
      `P(${CMP_WORDS[p.cmp]} ${p.thresholdFt} ft) = ${round(m.pYes * 100)}%.`,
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
    };
  },
};
