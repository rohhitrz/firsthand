import { CMP_WORDS, dampedChange, horizonSd, linearFit, probReported, round, valueAt, type Cmp, type Point } from "../calc.ts";
import { fetchJson, HttpError } from "../http.ts";
import { parseComparator, parseTargetInstant, type Market } from "../markets.ts";
import type { Finding, Handler } from "./types.ts";

/**
 * German federal waterway gauges (PEGELONLINE, WSV), e.g. the Rhine at Kaub.
 * Uses the official water-level forecast series when the station publishes one,
 * else a damped trend of the last three days of readings.
 */

const API = "https://pegelonline.wsv.de/webservices/rest-api/v2";
const P_FLOOR = 0.03;
const TREND_TAU_HOURS = 36;

const KNOWN: Record<string, { uuid: string; name: string }> = {
  kaub: { uuid: "1d26e504-7f9e-480a-b52c-5932be6549ab", name: "KAUB" },
};

export interface PegelParams {
  uuid: string;
  name: string;
  cmp: Cmp;
  thresholdCm: number;
  target: Date;
}

export function matchPegel(m: Pick<Market, "question" | "dataSources">): PegelParams | null {
  const fromSource = m.dataSources.map((u) => /pegelonline\.wsv\.de\/.*stations\/([0-9a-f-]{36})\//i.exec(u)?.[1]).find(Boolean);
  const q = m.question.toLowerCase();
  const knownKey = Object.keys(KNOWN).find((k) => q.includes(k));
  const uuid = fromSource ?? (knownKey ? KNOWN[knownKey].uuid : undefined);
  if (!uuid) return null;
  const t = /(\d+(?:\.\d+)?)\s*cm\b/i.exec(m.question);
  const target = parseTargetInstant(m.question);
  if (!t || !target) return null;
  const cmp = parseComparator(m.question.slice(Math.max(0, t.index - 30)));
  if (!cmp) return null;
  return { uuid, name: knownKey ? KNOWN[knownKey].name : uuid, cmp, thresholdCm: Number(t[1]), target };
}

interface Measurement {
  timestamp: string;
  value: number;
}

export function toPoints(ms: Measurement[]): Point[] {
  return ms
    .filter((x) => typeof x.value === "number" && Number.isFinite(x.value))
    .map((x) => ({ t: new Date(x.timestamp), v: x.value }))
    .sort((a, b) => a.t.getTime() - b.t.getTime());
}

/** Readings on the full hour over the last `hours` hours (gauges report every 15 minutes). */
export function hourlyTail(points: Point[], hours: number): Point[] {
  if (points.length === 0) return [];
  const last = points[points.length - 1].t.getTime();
  return points.filter((p) => p.t.getUTCMinutes() === 0 && last - p.t.getTime() <= hours * 3_600_000);
}

export interface PegelModel {
  method: "forecast" | "trend";
  latest: Point;
  meanCm: number;
  sdCm: number;
  leadDays: number;
  slopePerDay?: number;
  pYes: number;
}

/** P(Yes) from readings and, when available, the official forecast series. */
export function pegelModel(p: PegelParams, readings: Point[], forecast: Point[] | null, now: Date): PegelModel {
  const latest = readings[readings.length - 1];
  if (!latest) throw new Error("No gauge readings");
  const hoursAhead = (p.target.getTime() - latest.t.getTime()) / 3_600_000;
  const leadDays = Math.max(0, (p.target.getTime() - now.getTime()) / 86_400_000);

  let meanCm: number;
  let sdCm: number;
  let method: PegelModel["method"];
  let slopePerDay: number | undefined;
  const fc = forecast ? valueAt(forecast, p.target) : null;
  if (fc !== null) {
    method = "forecast";
    meanCm = fc;
    sdCm = horizonSd(3, 2, leadDays);
  } else {
    method = "trend";
    const tail = hourlyTail(readings, 72);
    const t0 = latest.t.getTime();
    const fit = linearFit(
      tail.map((x) => (x.t.getTime() - t0) / 3_600_000),
      tail.map((x) => x.v),
    );
    slopePerDay = fit.slope * 24;
    meanCm = latest.v + dampedChange(fit.slope, hoursAhead, TREND_TAU_HOURS);
    sdCm = horizonSd(3, 3, Math.max(0, hoursAhead / 24)) + fit.residualSd;
  }
  const raw = probReported(p.cmp, p.thresholdCm, meanCm, sdCm, 1);
  const pYes = Math.min(1 - P_FLOOR, Math.max(P_FLOOR, raw));
  return { method, latest, meanCm, sdCm, leadDays, slopePerDay, pYes };
}

interface StationTimeseries {
  shortname: string;
  longname?: string;
}

export const pegelonline: Handler<PegelParams> = {
  name: "pegelonline",
  match: matchPegel,
  async run(market, p, now): Promise<Finding> {
    const wUrl = `${API}/stations/${p.uuid}/W/measurements.json?start=P10D`;
    const readings = toPoints(await fetchJson<Measurement[]>(wUrl));
    if (readings.length < 12) throw new Error(`Only ${readings.length} readings from ${wUrl}`);

    // The official forecast series, where the station has one (shortname starting with "WV").
    let forecast: Point[] | null = null;
    let forecastUrl: string | null = null;
    try {
      const station = await fetchJson<{ timeseries?: StationTimeseries[] }>(`${API}/stations/${p.uuid}.json?includeTimeseries=true`);
      const ts = station.timeseries?.find((t) => /^WV/i.test(t.shortname));
      if (ts) {
        forecastUrl = `${API}/stations/${p.uuid}/${ts.shortname}/measurements.json`;
        const f = toPoints(await fetchJson<Measurement[]>(forecastUrl));
        forecast = f.length ? f : null;
      }
    } catch (err) {
      if (!(err instanceof HttpError)) throw err;
    }
    const retrievedAt = new Date().toISOString();
    const m = pegelModel(p, readings, forecast, now);

    const latestTs = m.latest.t.toISOString();
    const target = p.target.toISOString();
    const first72 = hourlyTail(readings, 72)[0];
    const facts: string[] = [
      `PEGELONLINE (WSV) gauge ${p.name}: latest reading ${m.latest.v} cm at ${latestTs}${first72 ? `, against ${first72.v} cm at ${first72.t.toISOString()} (72 hours earlier)` : ""}.`,
    ];
    if (m.method === "forecast") {
      facts.push(`The station's published water-level forecast series gives ${round(m.meanCm)} cm for ${target}, the reading the market settles on.`);
    } else {
      const s = m.slopePerDay ?? 0;
      facts.push(`Over the last 72 hours the level changed by ${s >= 0 ? "+" : ""}${round(s)} cm per day (least-squares fit on hourly readings); carrying that trend forward with a fade-out puts ${target} at ${round(m.meanCm)} cm.`);
    }
    const working = [
      `Threshold: reading ${CMP_WORDS[p.cmp]} ${p.thresholdCm} cm at ${target} (whole cm, so the cut is ${p.cmp === "lt" || p.cmp === "gte" ? p.thresholdCm - 0.5 : p.thresholdCm + 0.5} cm).`,
      m.method === "forecast"
        ? `Expected level: the forecast value at ${target}, ${round(m.meanCm, 1)} cm.`
        : `Expected level: ${m.latest.v} + slope × τ × (1 − e^(−h/τ)) with slope ${round((m.slopePerDay ?? 0) / 24, 3)} cm/h, h = ${round((p.target.getTime() - m.latest.t.getTime()) / 3_600_000, 1)} h, τ = ${TREND_TAU_HOURS} h → ${round(m.meanCm, 1)} cm.`,
      m.method === "forecast"
        ? `Spread at ${round(m.leadDays, 2)} days lead: sd = 3 + 2 × lead = ${round(m.sdCm, 1)} cm (normal).`
        : `Spread over ${round((p.target.getTime() - m.latest.t.getTime()) / 86_400_000, 2)} days: sd = 3 + 3 × days + fit residual = ${round(m.sdCm, 1)} cm (normal).`,
      `P(${CMP_WORDS[p.cmp]} ${p.thresholdCm} cm) = ${round(m.pYes * 100)}%.`,
    ];
    const csv = [
      "series,time_utc,value_cm",
      ...hourlyTail(readings, 72).map((x) => `observed,${x.t.toISOString()},${x.v}`),
      ...(forecast ?? []).map((x) => `forecast,${x.t.toISOString()},${x.v}`),
    ].join("\n");

    const primaryUrl = m.method === "forecast" && forecastUrl ? forecastUrl : `${API}/stations/${p.uuid}/W/measurements.json`;
    return {
      pYes: m.pYes,
      facts,
      criterion: `The PEGELONLINE water level at ${p.name} at ${target} versus ${p.thresholdCm} cm.`,
      working,
      sources: [
        { url: primaryUrl, label: `PEGELONLINE ${p.name} ${m.method === "forecast" ? "water-level forecast" : "water level readings"}`, retrievedAt, publishedAt: latestTs },
      ],
      csv,
      csvName: `pegelonline-${p.name.toLowerCase()}-${latestTs.slice(0, 13)}.csv`,
      factKey: `pegel:${p.uuid}:${m.method}:${latestTs.slice(0, 13)}`,
    };
  },
};
