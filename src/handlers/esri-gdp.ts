import { CMP_WORDS, probReported, round, type Cmp } from "../calc.ts";
import { marketComparator, thresholdPercent, type Market } from "../markets.ts";
import type { Finding, Handler, SourceRef } from "./types.ts";

/**
 * Japan's second preliminary GDP estimate for Jul-Sep 2026 ("Will Japan's ESRI second preliminary
 * Jul-Sep 2026 real GDP … show q/q annualized growth ≥ 0.0%…"). ESRI revises the first estimate
 * mainly with the Ministry of Finance's quarterly corporate statistics (法人企業統計), which came
 * out on Dec 1. Three Japanese research houses published second-estimate forecasts from it the
 * same day, in Japanese only. Those figures don't change before ESRI's release, so they are fixed
 * here with the date they were read; the forecast is their average with a spread for forecast error.
 */

const QUARTER = "Jul-Sep 2026";
const RELEASE = "2026-12-07T23:50:00Z"; // Dec 8, 08:50 JST
const READ = "2026-12-04T05:00:00Z";
const FIRST_ESTIMATE = -0.1; // q/q annualized, %
/** Typical miss of a second-estimate forecast made after the MOF survey, q/q annualized points. */
const FORECAST_SD = 0.45;

export const FORECASTS: { house: string; forecast: number; published: string; url: string; quote: string }[] = [
  {
    house: "Mitsubishi UFJ Research and Consulting",
    forecast: 0.3,
    published: "2026-12-01",
    url: "https://www.murc.jp/wp-content/uploads/2026/12/gdp_est_2612_01.pdf",
    quote: "前期比＋0.1%（年率換算＋0.3%）",
  },
  {
    house: "Daiwa Institute of Research",
    forecast: 0.2,
    published: "2026-12-01",
    url: "https://www.dir.co.jp/report/research/economics/japan/20261201_026223.html",
    quote: "前期比年率＋0.2％と、1次速報（同▲0.1％）から上方修正",
  },
  {
    house: "Japan Research Institute",
    forecast: -0.1,
    published: "2026-12-01",
    url: "https://www.jri.co.jp/report/research/detail/17153/",
    quote: "前期比年率▲0.1％（前期比▲0.0％）",
  },
];

export interface GdpParams {
  cmp: Cmp;
  threshold: number;
}

export function matchEsriGdp(m: Pick<Market, "question"> & { resolutionCriteria?: string }): GdpParams | null {
  const q = m.question;
  if (!/\b(ESRI|Japan)/.test(q) || !/\b(second|2nd)[- ]?(preliminary|prelim|estimate)/i.test(q) || !/\bGDP\b/.test(q)) return null;
  if (!/\b(Jul(?:y)?\s*[-–]\s*Sep(?:t(?:ember)?)?\.?\s+2026|Q3\s+2026|third quarter(?: of)? 2026|2026\s*Q3)\b/i.test(q)) return null;
  const threshold = thresholdPercent(m);
  const cmp = marketComparator(m);
  if (threshold === null || !cmp) return null;
  return { cmp, threshold };
}

export const esriGdp: Handler<GdpParams> = {
  name: "esri-gdp",
  match: matchEsriGdp,
  async run(_market, p, now): Promise<Finding> {
    const n = FORECASTS.length;
    const mean = FORECASTS.reduce((s, f) => s + f.forecast, 0) / n;
    const spread = Math.sqrt(FORECASTS.reduce((s, f) => s + (f.forecast - mean) ** 2, 0) / (n - 1));
    const pYes = Math.min(0.97, Math.max(0.03, probReported(p.cmp, p.threshold, mean, FORECAST_SD, 0.1)));
    const want = `${CMP_WORDS[p.cmp]} ${p.threshold.toFixed(1)}%`;
    const sources: SourceRef[] = FORECASTS.map((f) => ({
      url: f.url,
      label: `${f.house}, second-estimate GDP forecast (Japanese)`,
      retrievedAt: READ,
      publishedAt: f.published,
    }));
    const fmt = (x: number) => `${x >= 0 ? "+" : ""}${x.toFixed(1)}%`;
    return {
      pYes,
      facts: [
        `ESRI's first estimate for ${QUARTER} real GDP was ${fmt(FIRST_ESTIMATE)} q/q annualized; the second estimate is due ${RELEASE} (Dec 8, 08:50 JST).`,
        `On Dec 1, after the Ministry of Finance's Jul-Sep corporate statistics (法人企業統計) showed capital spending up 2.2% q/q seasonally adjusted, three Japanese research houses published second-estimate forecasts, in Japanese only:`,
        ...FORECASTS.map((f) => `${f.house} (${f.published}): ${fmt(f.forecast)} q/q annualized ("${f.quote}").`),
        `Two of the three expect an upward revision to positive growth; the Japan Research Institute expects capital spending to be revised down and public investment up, leaving growth at ${fmt(FIRST_ESTIMATE)}.`,
      ],
      criterion: `ESRI's second preliminary ${QUARTER} real GDP, q/q annualized and seasonally adjusted, reported to one decimal, versus ${p.threshold.toFixed(1)}%.`,
      working: [
        `Average of the three forecasts: (${FORECASTS.map((f) => f.forecast.toFixed(1)).join(" + ")}) / ${n} = ${round(mean, 2)}%; their spread is ${round(spread, 2)} points.`,
        `Model: the published figure ~ N(${round(mean, 2)}, ${FORECAST_SD}), where ${FORECAST_SD} points is an assumed typical miss of a second-estimate forecast made after the MOF survey.`,
        `P(reported ${want}) with a one-decimal report: ${round(pYes * 100)}%.`,
        `These forecasts were all published Dec 1 and will not change before ESRI's release.`,
      ],
      sources,
      csv: ["house,published,forecast_qq_annualized_pct,url", ...FORECASTS.map((f) => `${f.house},${f.published},${f.forecast},${f.url}`)].join("\n"),
      csvName: "esri-gdp-2026q3-second-estimate-forecasts.csv",
      factKey: "esri-gdp:2026q3:forecasts-2026-12-01",
      value: round(mean, 2),
      minChange: 0.1,
      hold: now.getTime() >= Date.parse(RELEASE) ? "ESRI's second estimate is out; the forecasts no longer apply" : undefined,
    };
  },
};
