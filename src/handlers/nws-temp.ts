import { CMP_WORDS, cToF, horizonSd, probReported, round, type Cmp } from "../calc.ts";
import { fetchJson } from "../http.ts";
import { marketComparator, parseDateWords, type Market } from "../markets.ts";
import { NotYet, type Finding, type Handler } from "./types.ts";

/** A normal tail is too sure of itself for weather; never claim more than 97/3. */
const P_FLOOR = 0.03;

/**
 * Daily minimum / maximum temperature markets that settle on an NWS Daily Climatological
 * Report (CLI). Source: the NWS gridded forecast (api.weather.gov), hourly temperatures
 * over the CLI's local-standard-time calendar day.
 */

interface Place {
  label: string;
  lat: number;
  lon: number;
  /** Local standard time offset from UTC in hours (CLI days use standard time all year). */
  stdOffset: number;
  cli: string;
}

export const PLACES: Record<string, Place> = {
  "central park": { label: "Central Park, NY (KNYC)", lat: 40.7789, lon: -73.9692, stdOffset: -5, cli: "NYC" },
};

/** Hourly grid values miss the true extreme between hours; the true min is a little lower, the max a little higher. */
export const EXTREME_BIAS_F = 0.7;

export interface TempParams {
  place: Place;
  kind: "min" | "max";
  cmp: Cmp;
  thresholdF: number;
  date: { y: number; m: number; d: number };
}

export function matchTemp(m: string | Pick<Market, "question" | "resolutionCriteria">): TempParams | null {
  const market = typeof m === "string" ? { question: m } : m;
  const question = market.question;
  const q = question.toLowerCase();
  if (!/temperature/.test(q)) return null;
  const key = Object.keys(PLACES).find((k) => q.includes(k));
  if (!key) return null;
  const kind = /\b(minimum|low)\b/.test(q) ? "min" : /\b(maximum|high)\b/.test(q) ? "max" : null;
  if (!kind) return null;
  const t = /(-?\d+(?:\.\d+)?)\s*°\s*F/i.exec(question);
  const date = parseDateWords(question);
  if (!t || !date) return null;
  // The whole question, cross-checked against the "Yes, …" outcome label; skip if they disagree.
  const cmp = marketComparator(market);
  if (!cmp) return null;
  return { place: PLACES[key], kind, cmp, thresholdF: Number(t[1]), date };
}

// ---------- grid parsing ----------

export interface GridValue {
  validTime: string; // "2026-12-04T05:00:00+00:00/PT3H"
  value: number | null;
}

/** ISO 8601 duration (PnDTnHnM) to hours. */
export function durationHours(d: string): number {
  const r = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?)?$/.exec(d);
  if (!r) throw new Error(`Bad duration ${d}`);
  return Number(r[1] ?? 0) * 24 + Number(r[2] ?? 0) + Number(r[3] ?? 0) / 60;
}

/** Expands "start/PTnH" grid values into one point per hour. */
export function expandHourly(values: GridValue[]): { t: Date; value: number }[] {
  const out: { t: Date; value: number }[] = [];
  for (const v of values) {
    if (v.value === null || v.value === undefined) continue;
    const [start, dur] = v.validTime.split("/");
    const t0 = Date.parse(start);
    const hours = Math.max(1, Math.round(durationHours(dur)));
    for (let h = 0; h < hours; h++) out.push({ t: new Date(t0 + h * 3_600_000), value: v.value });
  }
  return out.sort((a, b) => a.t.getTime() - b.t.getTime());
}

/** The CLI calendar day in UTC: local standard midnight to next midnight. */
export function cliDayWindow(date: { y: number; m: number; d: number }, stdOffset: number): { start: Date; end: Date } {
  const start = new Date(Date.UTC(date.y, date.m, date.d, -stdOffset, 0));
  return { start, end: new Date(start.getTime() + 24 * 3_600_000) };
}

export interface DayExtreme {
  valueF: number;
  at: Date;
  hours: number;
  rows: { t: Date; c: number; f: number }[];
}

/** Min or max of hourly °C values inside [start, end), returned in °F. The next midnight belongs to the next day. */
export function dayExtreme(hourly: { t: Date; value: number }[], start: Date, end: Date, kind: "min" | "max"): DayExtreme | null {
  const rows = hourly
    .filter((p) => p.t.getTime() >= start.getTime() && p.t.getTime() < end.getTime())
    .map((p) => ({ t: p.t, c: p.value, f: cToF(p.value) }));
  if (rows.length < 20) return null; // the grid must cover nearly the whole day
  let best = rows[0];
  for (const r of rows) if (kind === "min" ? r.f < best.f : r.f > best.f) best = r;
  return { valueF: best.f, at: best.t, hours: rows.length, rows };
}

function localClock(t: Date, stdOffset: number): string {
  const l = new Date(t.getTime() + stdOffset * 3_600_000);
  return `${l.toISOString().slice(0, 10)} ${l.toISOString().slice(11, 16)}`;
}

// ---------- the handler ----------

interface PointsResponse {
  properties: { forecastGridData: string; gridId: string; gridX: number; gridY: number };
}
interface GridResponse {
  properties: { updateTime: string; temperature: { uom: string; values: GridValue[] } };
}

export interface TempModel {
  forecastF: number;
  meanF: number;
  sdF: number;
  leadDays: number;
  pYes: number;
}

/** Turns a grid extreme into P(Yes), with the extreme-between-hours bias and a lead-time spread. */
export function tempModel(p: TempParams, gridExtremeF: number, at: Date, now: Date): TempModel {
  const leadDays = Math.max(0, (at.getTime() - now.getTime()) / 86_400_000);
  const meanF = p.kind === "min" ? gridExtremeF - EXTREME_BIAS_F : gridExtremeF + EXTREME_BIAS_F;
  const sdF = horizonSd(1.8, 0.6, leadDays);
  const raw = probReported(p.cmp, p.thresholdF, meanF, sdF, 1);
  const pYes = Math.min(1 - P_FLOOR, Math.max(P_FLOOR, raw));
  return { forecastF: gridExtremeF, meanF, sdF, leadDays, pYes };
}

export const nwsTemp: Handler<TempParams> = {
  name: "nws-temp",
  match: (m: Market) => matchTemp(m),
  async run(market, p, now): Promise<Finding> {
    const headers = { Accept: "application/geo+json" };
    const pointsUrl = `https://api.weather.gov/points/${p.place.lat},${p.place.lon}`;
    const points = await fetchJson<PointsResponse>(pointsUrl, { headers });
    const gridUrl = points.properties.forecastGridData;
    const grid = await fetchJson<GridResponse>(gridUrl, { headers });
    const retrievedAt = new Date().toISOString();
    const temp = grid.properties.temperature;
    if (!/degC/.test(temp.uom)) throw new Error(`Unexpected temperature unit ${temp.uom}`);

    const { start, end } = cliDayWindow(p.date, p.place.stdOffset);
    const ext = dayExtreme(expandHourly(temp.values), start, end, p.kind);
    if (!ext) {
      const hourly = expandHourly(temp.values);
      const lastT = hourly.at(-1)?.t.getTime() ?? 0;
      // Only "the forecast hasn't reached this day yet" is worth waiting for. A day that is partly
      // over (the grid drops past hours) or a gap inside the grid is a real failure.
      if (lastT < end.getTime() - 3_600_000) throw new NotYet(`the NWS grid forecast does not reach ${start.toISOString()}..${end.toISOString()} yet`);
      throw new Error(`the NWS grid covers too few hours of ${start.toISOString()}..${end.toISOString()} (the day may be partly over)`);
    }
    const model = tempModel(p, ext.valueF, ext.at, now);

    const issued = grid.properties.updateTime;
    const word = p.kind === "min" ? "minimum" : "maximum";
    const dayLabel = start.toISOString().slice(0, 10);
    const cut = p.cmp === "gte" || p.cmp === "lt" ? p.thresholdF - 0.5 : p.thresholdF + 0.5;
    const tz = `UTC${p.place.stdOffset}`;

    const facts = [
      `The NWS gridded forecast for ${p.place.label} (grid ${points.properties.gridId} ${points.properties.gridX},${points.properties.gridY}, issued ${issued}) has the hourly temperatures for ${dayLabel} reaching a ${word} of ${round(ext.valueF)}°F (${round(ext.rows.find((r) => r.t === ext.at)!.c)}°C) at ${localClock(ext.at, p.place.stdOffset)} local standard time.`,
      `The CLI reports whole °F, so "${CMP_WORDS[p.cmp]} ${p.thresholdF}°F" in the report means a true ${word} ${p.cmp === "gte" || p.cmp === "gt" ? "of at least" : "below"} ${cut}°F.`,
    ];
    const working = [
      `Window: the CLI calendar day ${dayLabel}, midnight to midnight local standard time (${tz}) = ${start.toISOString()} to ${end.toISOString()}; ${ext.hours} hourly grid values.`,
      `Grid ${word}: ${round(ext.valueF, 2)}°F. Model assumption: hourly values miss the extreme between hours, so the expected true ${word} is ${p.kind === "min" ? "lower" : "higher"} by ${EXTREME_BIAS_F}°F: ${round(model.meanF, 2)}°F.`,
      `Model assumption: forecast error is normal with sd = 1.8 + 0.6 × lead; at ${round(model.leadDays, 2)} days lead that is ${round(model.sdF, 2)}°F.`,
      `P(reported ${word} ${CMP_WORDS[p.cmp]} ${p.thresholdF}°F) = P(true ${word} ${p.cmp === "gte" || p.cmp === "gt" ? "≥" : "<"} ${cut}°F) = ${round(model.pYes * 100)}%${model.pYes === P_FLOOR || model.pYes === 1 - P_FLOOR ? ` (model assumption: capped at ${P_FLOOR * 100}–${100 - P_FLOOR * 100}%; the normal tail alone is more extreme)` : ""}.`,
    ];
    const csv = [
      "valid_time_utc,local_standard_time,temp_c,temp_f",
      ...ext.rows.map((r) => `${r.t.toISOString()},${localClock(r.t, p.place.stdOffset)},${round(r.c, 2)},${round(r.f, 2)}`),
    ].join("\n");

    return {
      pYes: model.pYes,
      facts,
      criterion: `The ${word} temperature (°F) for ${dayLabel} in the final NWS CLI for ${p.place.label} versus ${p.thresholdF}°F.`,
      working,
      sources: [
        { url: gridUrl, label: `NWS gridded forecast data, ${points.properties.gridId} ${points.properties.gridX},${points.properties.gridY}`, retrievedAt, publishedAt: issued },
        { url: `https://forecast.weather.gov/product.php?site=NWS&product=CLI&issuedby=${p.place.cli}`, label: `NWS CLI ${p.place.cli}`, retrievedAt },
      ],
      csv,
      csvName: `nws-grid-${p.place.cli.toLowerCase()}-${dayLabel}.csv`,
      factKey: `nws-grid:${points.properties.gridId}/${points.properties.gridX},${points.properties.gridY}:${issued}:${dayLabel}:${p.kind}`,
      value: round(ext.valueF, 1),
      minChange: 1,
    };
  },
};
