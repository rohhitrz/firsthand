import { CMP_WORDS, probReported, round, type Cmp } from "../calc.ts";
import { marketComparator, thresholdPercent, type Market } from "../markets.ts";
import type { Finding, Handler, SourceRef } from "./types.ts";

/**
 * Mexico's November 2026 annual inflation ("Will INEGI report Mexico's Nov 2026 annual INPC
 * inflation at ≥3.80%…"). INEGI's monthly index is the average of the month's two half-month
 * indices, and the first half of November is already published. So the month's annual rate is a
 * straight line in one unknown: how much prices move from the first to the second half of
 * November. The published levels are fixed here with the date they were read; the second-half
 * move is a stated assumption, checked against the two past Novembers that the same levels give.
 */

const READ = "2026-12-04T05:30:00Z";
const RELEASE = "2026-12-09T12:00:00Z"; // INEGI publishes at 06:00 Mexico City time

/** INPC (2Q Jul 2018 = 100), first half of November 2026, and its annual rate. */
const H1_2026 = 148.11;
const H1_2026_ANNUAL = 3.96;
const H1_2025_ANNUAL = 3.61;
/** Monthly INPC, November 2025, and the November 2024 and first-half 2024 annual rates. */
const NOV_2025 = 142.645;
const NOV_2025_ANNUAL = 3.8;
const H1_2024_ANNUAL = 4.56;

/** Assumed second-half-November move, first half to second half, %. */
const MOVE_MEAN = 0.1;
const MOVE_SD = 0.2;

const SOURCES: SourceRef[] = [
  {
    url: "https://www.inegi.org.mx/contenidos/saladeprensa/boletines/2026/inpc/inpc_1q2026_11.pdf",
    label: "INEGI press release 701/26, INPC first half of November 2026",
    retrievedAt: READ,
    publishedAt: "2026-11-24",
  },
  {
    url: "https://www.nmas.com.mx/economia/aumenta-otra-vez-inflacion-en-mexico-estos-productos-subieron-de-precio-al-cierre-de-noviembre-2025/",
    label: "N+, INEGI's November 2025 INPC (level 142.645, annual 3.80%)",
    retrievedAt: READ,
    publishedAt: "2025-12-09",
  },
  {
    url: "https://www.cefp.gob.mx/ixDOCs/2017/252-251209.pdf",
    label: "Chamber of Deputies CEFP, November 2025 inflation (3.80%, against 4.55% in November 2024)",
    retrievedAt: READ,
    publishedAt: "2025-12-09",
  },
  {
    url: "https://www.excelsior.com.mx/finanzas/inflacion-mexico-sube-primera-quincena-noviembre-inegi",
    label: "Excélsior, first half of November 2026 (+0.54% biweekly; 3.61% a year earlier)",
    retrievedAt: READ,
    publishedAt: "2026-11-24",
  },
  {
    url: "https://www.unotv.com/negocios/el-buen-fin-2026-durara-cinco-dias-la-edicion-16-sera-del-13-al-17-de-noviembre/",
    label: "Uno TV, Buen Fin 2026 runs November 13 to 17",
    retrievedAt: READ,
  },
];

export interface InpcParams {
  cmp: Cmp;
  threshold: number;
}

export function matchInegiInpc(m: Pick<Market, "question"> & { resolutionCriteria?: string }): InpcParams | null {
  const q = m.question;
  if (!/\bINEGI\b|\bMexic/i.test(q) || !/\b(INPC|CPI|inflation|consumer prices?)\b/i.test(q) || !/\b(annual|year[- ]on[- ]year|y\/y|yoy)\b/i.test(q)) return null;
  if (!/\bNov(?:ember)?\.?\s+2026\b/i.test(q) || /\b(half|quincena|biweekly|fortnight|core|subyacente)\b/i.test(q)) return null;
  const threshold = thresholdPercent(m);
  const cmp = marketComparator(m);
  if (threshold === null || !cmp) return null;
  return { cmp, threshold };
}

/** Second-half level implied by a monthly level and the first-half level. */
const secondHalf = (monthly: number, firstHalf: number) => 2 * monthly - firstHalf;

export const inegiInpc: Handler<InpcParams> = {
  name: "inegi-inpc",
  match: matchInegiInpc,
  async run(_market, p, now): Promise<Finding> {
    // Past Novembers' second-half moves, from published levels and annual rates alone.
    const h1_2025 = H1_2026 / (1 + H1_2026_ANNUAL / 100);
    const h2_2025 = secondHalf(NOV_2025, h1_2025);
    const move2025 = (h2_2025 / h1_2025 - 1) * 100;
    const h1_2024 = h1_2025 / (1 + H1_2025_ANNUAL / 100);
    const nov2024 = NOV_2025 / (1 + NOV_2025_ANNUAL / 100);
    const h2_2024 = secondHalf(nov2024, h1_2024);
    const move2024 = (h2_2024 / h1_2024 - 1) * 100;

    // November 2026 annual rate = base + slope × second-half move (in %).
    const base = (H1_2026 / NOV_2025 - 1) * 100;
    const slope = H1_2026 / (2 * NOV_2025);
    const mean = base + slope * MOVE_MEAN;
    const sd = slope * MOVE_SD;
    const pYes = Math.min(0.97, Math.max(0.03, probReported(p.cmp, p.threshold, mean, sd, 0.01)));
    // The move at which the reported rate lands exactly on the line (2-decimal rounding).
    const edgeRate = p.cmp === "gte" || p.cmp === "lt" ? p.threshold - 0.005 : p.threshold + 0.005;
    const breakEven = (edgeRate - base) / slope;
    const want = `${CMP_WORDS[p.cmp]} ${p.threshold.toFixed(2)}%`;
    const f = (x: number, d = 2) => `${x >= 0 ? "+" : ""}${x.toFixed(d)}%`;

    return {
      pYes,
      facts: [
        `INEGI (release 701/26, Nov 24): the INPC for the first half of November 2026 was ${H1_2026.toFixed(3)}, ${H1_2026_ANNUAL.toFixed(2)}% above a year earlier and +0.54% on the second half of October.`,
        `INEGI's November 2025 monthly INPC was ${NOV_2025.toFixed(3)} (annual ${NOV_2025_ANNUAL.toFixed(2)}%), and INEGI's monthly index is the average of the month's two half-month indices.`,
        `So November 2026's annual rate depends only on the second half of November: it lands ${want} only if prices move ${f(breakEven)} or ${p.cmp === "gte" || p.cmp === "gt" ? "more" : "less"} from the first half.`,
        `The same published figures put the second-half-November move at ${f(move2025)} in 2025 and ${f(move2024)} in 2024.`,
        `Buen Fin 2026 ran November 13 to 17, three of its five discount days in the first half; core prices fell 0.10% in that first half, so the discounts are already in the first-half index.`,
      ],
      criterion: `INEGI's November 2026 annual INPC inflation for the whole month, reported to 2 decimals, versus ${p.threshold.toFixed(2)}%.`,
      working: [
        `Annual rate = ((${H1_2026.toFixed(3)} + second-half index) / 2) / ${NOV_2025.toFixed(3)} − 1 = ${round(base, 3)}% + ${round(slope, 4)} × (second-half move in %).`,
        `Past moves: 2025 first half ${round(h1_2025, 3)} (= ${H1_2026.toFixed(3)} / ${1 + H1_2026_ANNUAL / 100}), second half ${round(h2_2025, 3)} (= 2 × ${NOV_2025} − first half): ${f(move2025)}. 2024 by the same steps from the 3.61% and 3.80% annual rates: ${f(move2024)}.`,
        `Assumption: the 2026 second-half move ~ N(${f(MOVE_MEAN)}, ${MOVE_SD} points). Buen Fin's split in 2026 (two discount days in the second half) matches 2025 (Nov 14-17), when the move was positive; in 2024 (Nov 15-18, three days in the second half) it was negative.`,
        `Risk to Yes: vegetable prices jumped in the first half and could fall back in the second.`,
        `November 2026 annual rate ~ N(${round(mean, 3)}, ${round(sd, 3)}); P(reported ${want}) = ${round(pYes * 100)}%.`,
      ],
      sources: SOURCES,
      csv: [
        "period,inpc,annual_pct,note",
        `2024-11 first half,${round(h1_2024, 3)},${H1_2024_ANNUAL},derived`,
        `2024-11 second half,${round(h2_2024, 3)},,derived`,
        `2024-11 month,${round(nov2024, 3)},4.55,derived from 2025`,
        `2025-11 first half,${round(h1_2025, 3)},${H1_2025_ANNUAL},derived`,
        `2025-11 second half,${round(h2_2025, 3)},,derived`,
        `2025-11 month,${NOV_2025},${NOV_2025_ANNUAL},INEGI`,
        `2026-11 first half,${H1_2026},${H1_2026_ANNUAL},INEGI 701/26`,
      ].join("\n"),
      csvName: "inegi-inpc-2026-11.csv",
      factKey: `inegi-inpc:2026-11:h1=${H1_2026}`,
      value: round(mean, 2),
      minChange: 0.05,
      hold: now.getTime() >= Date.parse(RELEASE) ? "INEGI's November figure is out" : undefined,
    };
  },
};
