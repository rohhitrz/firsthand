import { CMP_WORDS, horizonSd, probReported, round, type Cmp } from "../calc.ts";
import { fetchJson } from "../http.ts";
import { marketComparator, parseDateWords, parseUtcTime, type Market } from "../markets.ts";
import { NotYet, type Finding, type Handler } from "./types.ts";

/**
 * Airport temperature at a set hour, settled on the METAR (whole °C), e.g. Warsaw Chopin (EPWA)
 * at 12:00 UTC. Source: Open-Meteo, three independent weather models at the airport's coordinates.
 */

const P_FLOOR = 0.03;
export const MODELS = ["ecmwf_ifs025", "icon_eu", "gfs_seamless"] as const;

interface Airport {
  icao: string;
  name: string;
  lat: number;
  lon: number;
  aliases: string[];
}

export const AIRPORTS: Airport[] = [
  { icao: "EPWA", name: "Warsaw Chopin", lat: 52.1657, lon: 20.9671, aliases: ["warsaw"] },
];

export interface MetarParams {
  airport: Airport;
  cmp: Cmp;
  thresholdC: number;
  target: Date;
}

type MetarMarket = Pick<Market, "question"> & { resolutionCriteria?: string; dataSources?: string[] };

export function matchMetar(m: string | MetarMarket): MetarParams | null {
  const market: MetarMarket = typeof m === "string" ? { question: m } : m;
  const question = market.question;
  if (!/\b(temperature|metar)\b/i.test(question)) return null;
  const q = question.toLowerCase();
  const context = `${question} ${market.resolutionCriteria ?? ""} ${(market.dataSources ?? []).join(" ")}`;
  const airport = AIRPORTS.find((a) => context.includes(a.icao) || (a.aliases.some((x) => new RegExp(`\\b${x}\\b`).test(q)) && /\bMETAR\b/i.test(context)));
  if (!airport) return null;
  // Whole-°C rounding below assumes the market settles on the airport's METAR report.
  if (!new RegExp(`\\b(METAR|${airport.icao})\\b`, "i").test(context)) return null;
  const t = /(-?\d+(?:\.\d+)?)\s*°\s*C/i.exec(question);
  const d = parseDateWords(question);
  const mins = parseUtcTime(question);
  if (!t || !d || mins === null) return null; // an hourly METAR market names its hour
  const cmp = marketComparator(market);
  if (!cmp) return null;
  return { airport, cmp, thresholdC: Number(t[1]), target: new Date(Date.UTC(d.y, d.m, d.d, 0, mins)) };
}

export interface OpenMeteoHourly {
  hourly: Record<string, (number | null)[] | string[]> & { time: string[] };
}

/** Each model's temperature at the target hour (times are GMT, "YYYY-MM-DDTHH:MM"). */
export function modelValuesAt(body: OpenMeteoHourly, target: Date): Record<string, number> {
  const key = target.toISOString().slice(0, 16);
  const i = body.hourly.time.indexOf(key);
  if (i < 0) return {};
  const out: Record<string, number> = {};
  for (const m of MODELS) {
    const v = (body.hourly[`temperature_2m_${m}`] as (number | null)[] | undefined)?.[i];
    if (typeof v === "number") out[m] = v;
  }
  return out;
}

export interface MetarModel {
  values: Record<string, number>;
  meanC: number;
  spreadC: number;
  sdC: number;
  leadDays: number;
  pYes: number;
}

/** Mean of the models; spread combines their disagreement with lead-time error. */
export function metarModel(p: MetarParams, values: Record<string, number>, now: Date): MetarModel {
  const xs = Object.values(values);
  if (xs.length < 2) throw new Error("Fewer than two models cover the target hour");
  const meanC = xs.reduce((a, b) => a + b, 0) / xs.length;
  const spreadC = Math.sqrt(xs.reduce((a, b) => a + (b - meanC) ** 2, 0) / (xs.length - 1));
  const leadDays = Math.max(0, (p.target.getTime() - now.getTime()) / 86_400_000);
  const base = horizonSd(1.0, 0.4, leadDays);
  const sdC = Math.sqrt(base ** 2 + spreadC ** 2);
  const raw = probReported(p.cmp, p.thresholdC, meanC, sdC, 1);
  return { values, meanC, spreadC, sdC, leadDays, pYes: Math.min(1 - P_FLOOR, Math.max(P_FLOOR, raw)) };
}

export const openMeteo: Handler<MetarParams> = {
  name: "openmeteo",
  match: (m: Market) => matchMetar(m),
  async run(market, p, now): Promise<Finding> {
    const q = new URLSearchParams({
      latitude: String(p.airport.lat),
      longitude: String(p.airport.lon),
      hourly: "temperature_2m",
      models: MODELS.join(","),
      timezone: "GMT",
      forecast_days: "16",
    });
    const url = `https://api.open-meteo.com/v1/forecast?${q}`;
    const body = await fetchJson<OpenMeteoHourly>(url);
    const retrievedAt = new Date().toISOString();
    const lastTime = body.hourly.time.at(-1);
    if (!lastTime || Date.parse(`${lastTime}:00Z`) < p.target.getTime()) throw new NotYet(`the Open-Meteo forecast does not reach ${p.target.toISOString()} yet`);
    const m = metarModel(p, modelValuesAt(body, p.target), now);
    const target = p.target.toISOString();
    const list = Object.entries(m.values).map(([k, v]) => `${k} ${round(v, 1)}°C`).join(", ");
    const cut = p.cmp === "gte" || p.cmp === "lt" ? p.thresholdC - 0.5 : p.thresholdC + 0.5;

    const n = Object.keys(m.values).length;
    const facts = [
      `${n === 3 ? "Three" : "Two"} weather models for ${p.airport.name} (${p.airport.icao}) at ${target}, read from Open-Meteo at ${retrievedAt}: ${list}; mean ${round(m.meanC, 1)}°C.`,
      `METAR temperatures are whole °C, so "${CMP_WORDS[p.cmp]} ${p.thresholdC}°C" in the ${target.slice(11, 16)} UTC report means a true temperature ${p.cmp === "gte" || p.cmp === "gt" ? "of at least" : "below"} ${cut}°C.`,
    ];
    const working = [
      `Model mean ${round(m.meanC, 2)}°C; model spread (sd) ${round(m.spreadC, 2)}°C.`,
      `Model assumption: lead-time error is 1.0 + 0.4 × lead = ${round(horizonSd(1.0, 0.4, m.leadDays), 2)}°C at ${round(m.leadDays, 2)} days; combined with the model spread as √(lead error² + spread²) = ${round(m.sdC, 2)}°C, normal.`,
      `P(METAR ${CMP_WORDS[p.cmp]} ${p.thresholdC}°C) = P(true ${p.cmp === "gte" || p.cmp === "gt" ? "≥" : "<"} ${cut}°C) = ${round(m.pYes * 100)}%${m.pYes === P_FLOOR || m.pYes === 1 - P_FLOOR ? ` (model assumption: capped at ${P_FLOOR * 100}–${100 - P_FLOOR * 100}%)` : ""}.`,
    ];
    const i = body.hourly.time.indexOf(target.slice(0, 16));
    const rows = body.hourly.time
      .map((t, j) => ({ t, j }))
      .filter(({ j }) => Math.abs(j - i) <= 6)
      .map(({ t, j }) => [t, ...MODELS.map((mm) => (body.hourly[`temperature_2m_${mm}`] as (number | null)[] | undefined)?.[j] ?? "")].join(","));
    const csv = [`time_utc,${MODELS.join(",")}`, ...rows].join("\n");

    return {
      pYes: m.pYes,
      facts,
      criterion: `The ${p.airport.icao} METAR temperature at ${target} versus ${p.thresholdC}°C.`,
      working,
      sources: [{ url, label: `Open-Meteo forecast API (${MODELS.join(", ")})`, retrievedAt }],
      csv,
      csvName: `openmeteo-${p.airport.icao.toLowerCase()}-${target.slice(0, 13)}.csv`,
      factKey: `openmeteo:${p.airport.icao}:${target}:${retrievedAt.slice(0, 13)}`,
      value: round(m.meanC, 1),
      minChange: 1,
    };
  },
};
