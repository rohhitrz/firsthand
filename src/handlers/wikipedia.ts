import { CMP_WORDS, linearFit, probReported, round, type Cmp } from "../calc.ts";
import { fetchJson } from "../http.ts";
import { marketComparator, parseTargetInstant, type Market } from "../markets.ts";
import { readObservations, recordObservation, type Observation } from "../state.ts";
import type { Finding, Handler } from "./types.ts";

/**
 * English Wikipedia article-count markets ("7,275,500 or more articles at 12:00 UTC on Dec 10").
 * Source: the MediaWiki siteinfo statistics, the same count as Special:Statistics. The API gives
 * only the current count, so each run stores a reading and the growth rate comes from our own
 * readings. Nothing is sent until there are two readings at least 12 hours apart.
 */

export const API_URL = "https://en.wikipedia.org/w/api.php?action=query&meta=siteinfo&siprop=statistics&format=json&formatversion=2";
const STATS_PAGE = "https://en.wikipedia.org/wiki/Special:Statistics";
const SERIES = "enwiki-articles";
const P_FLOOR = 0.03;
export const MIN_SPAN_HOURS = 12;
/** Day-to-day noise in net article growth (creations minus deletions), as a share of the projected change. */
export const RATE_NOISE = 0.3;
export const SD_FLOOR = 60;

export interface WikiParams {
  cmp: Cmp;
  threshold: number;
  target: Date;
}

export function matchWikipedia(m: Pick<Market, "question"> & { resolutionCriteria?: string }): WikiParams | null {
  const q = m.question;
  if (!/\bEnglish Wikipedia\b|\ben\.wikipedia\b/i.test(q) || !/\barticles?\b/i.test(q)) return null;
  const t = /(\d{1,3}(?:,\d{3})+|\d{5,})\s*(?:or (?:more|higher|fewer|less)\s*)?articles?\b/i.exec(q) ?? /(\d{1,3}(?:,\d{3})+)/.exec(q);
  if (!t) return null;
  const target = parseTargetInstant(q);
  if (!target) return null;
  const cmp = marketComparator(m);
  if (!cmp) return null;
  return { cmp, threshold: Number(t[1].replace(/,/g, "")), target };
}

export interface WikiModel {
  latest: Observation;
  first: Observation;
  spanHours: number;
  perDay: number;
  meanCount: number;
  sd: number;
  pYes: number;
  hold?: string;
}

/** Projects the count to the target from the slope of our own readings. */
export function wikiModel(p: WikiParams, obs: Observation[]): WikiModel {
  if (obs.length === 0) throw new Error("No readings yet");
  const latest = obs[obs.length - 1];
  const first = obs[0];
  const spanHours = (Date.parse(latest.t) - Date.parse(first.t)) / 3_600_000;
  const t0 = Date.parse(latest.t);
  const fit = obs.length >= 2 ? linearFit(obs.map((o) => (Date.parse(o.t) - t0) / 86_400_000), obs.map((o) => o.v)) : null;
  const perDay = fit?.slope ?? 0;
  const daysAhead = Math.max(0, (p.target.getTime() - t0) / 86_400_000);
  const change = perDay * daysAhead;
  const meanCount = latest.v + change;
  const sd = Math.max(SD_FLOOR, RATE_NOISE * Math.abs(change) + (fit?.residualSd ?? 0));
  const raw = probReported(p.cmp, p.threshold, meanCount, sd, 1);
  const pYes = Math.min(1 - P_FLOOR, Math.max(P_FLOOR, raw));
  const hold = spanHours < MIN_SPAN_HOURS ? `only ${round(spanHours, 1)} hours of our own readings; need ${MIN_SPAN_HOURS} before the growth rate means anything` : undefined;
  return { latest, first, spanHours, perDay, meanCount, sd, pYes, hold };
}

interface SiteInfo {
  query?: { statistics?: { articles?: number } };
}

export const wikipedia: Handler<WikiParams> = {
  name: "wikipedia",
  match: matchWikipedia,
  async run(market, p, now): Promise<Finding> {
    const body = await fetchJson<SiteInfo>(API_URL);
    const count = body.query?.statistics?.articles;
    if (typeof count !== "number") throw new Error("siteinfo statistics has no article count");
    const retrievedAt = new Date().toISOString();
    recordObservation({ series: SERIES, t: now.toISOString(), v: count });
    const obs = readObservations(SERIES).filter((o) => Date.parse(o.t) <= now.getTime());
    const m = wikiModel(p, obs);
    const target = p.target.toISOString();

    const facts = [
      `English Wikipedia's article count (MediaWiki siteinfo statistics, the Special:Statistics figure) was ${m.latest.v.toLocaleString("en-US")} at ${m.latest.t}.`,
      m.spanHours > 0
        ? `It was ${m.first.v.toLocaleString("en-US")} at ${m.first.t}, ${round(m.spanHours, 1)} hours earlier: a net change of ${round(m.perDay, 0)} articles per day (least-squares fit on ${obs.length} readings).`
        : `This is the first reading; the growth rate needs a second one.`,
    ];
    const daysAhead = Math.max(0, (p.target.getTime() - Date.parse(m.latest.t)) / 86_400_000);
    const working = [
      `Threshold: article count ${CMP_WORDS[p.cmp]} ${p.threshold.toLocaleString("en-US")} at ${target}.`,
      `Projection: ${m.latest.v.toLocaleString("en-US")} + ${round(m.perDay, 0)}/day × ${round(daysAhead, 2)} days = ${round(m.meanCount, 0).toLocaleString("en-US")}.`,
      `Model assumption: the net daily growth varies by ${RATE_NOISE * 100}% of the projected change plus the fit residual, at least ${SD_FLOOR} articles: sd = ${round(m.sd, 0)} (normal).`,
      `P(${CMP_WORDS[p.cmp]} ${p.threshold.toLocaleString("en-US")}) = ${round(m.pYes * 100)}%${m.pYes === P_FLOOR || m.pYes === 1 - P_FLOOR ? ` (model assumption: capped at ${P_FLOOR * 100}–${100 - P_FLOOR * 100}%)` : ""}.`,
    ];
    const csv = ["reading_time_utc,articles", ...obs.map((o) => `${o.t},${o.v}`)].join("\n");

    return {
      pYes: m.pYes,
      facts,
      criterion: `English Wikipedia's article count at ${target} versus ${p.threshold.toLocaleString("en-US")}.`,
      working,
      sources: [
        { url: STATS_PAGE, label: "Wikipedia Special:Statistics", retrievedAt },
        { url: API_URL, label: "MediaWiki API siteinfo statistics", retrievedAt },
      ],
      csv,
      csvName: `enwiki-articles-${m.latest.t.slice(0, 13)}.csv`,
      factKey: `enwiki:${m.latest.t.slice(0, 13)}:${obs.length}`,
      value: round(m.meanCount, 0),
      minChange: 200,
      hold: m.hold,
    };
  },
};
