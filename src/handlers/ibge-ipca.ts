import { CMP_WORDS, probReported, round, type Cmp } from "../calc.ts";
import { fetchJson } from "../http.ts";
import { marketComparator, thresholdPercent, type Market } from "../markets.ts";
import { NotYet, type Finding, type Handler } from "./types.ts";

/**
 * Brazil IPCA monthly change markets ("Will IBGE report Brazil's Nov 2026 IPCA monthly change at
 * ≥0.35% (2 decimals)…"). Source: IBGE's SIDRA tables 7060 (IPCA) and 7062 (IPCA-15). The IPCA-15
 * for the same month comes out about two weeks before the IPCA and covers half of its window, so
 * the month's IPCA is fitted on that IPCA-15 and the previous month's IPCA; the spread is the fit's
 * own residuals over the past five years.
 */

export const SIDRA = "https://apisidra.ibge.gov.br/values";
const IPCA = { table: 7060, variable: 63 };
const IPCA15 = { table: 7062, variable: 355 };
const P_FLOOR = 0.03;
const FIT_MONTHS = 60;
const TAIL = 0.9;

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

export interface IpcaParams {
  cmp: Cmp;
  threshold: number;
  /** Reference month, "YYYY-MM". */
  month: string;
}

export function matchIpca(m: Pick<Market, "question"> & { resolutionCriteria?: string }): IpcaParams | null {
  const q = m.question;
  if (!/\bIPCA\b(?!\s*-?\s*15)/.test(q) || /IPCA\s*-?\s*15/i.test(q) || !/\bmonthly (change|variation|rate)\b/i.test(q)) return null;
  const mo = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)(?:uary|ruary|ch|il|e|y|ust|tember|ober|ember)?\.?\s+(20\d\d)\b/i.exec(q);
  const threshold = thresholdPercent(m);
  const cmp = marketComparator(m);
  if (!mo || threshold === null || !cmp) return null;
  return { cmp, threshold, month: `${mo[2]}-${String(MONTHS[mo[1].toLowerCase()]).padStart(2, "0")}` };
}

export interface MonthValue {
  month: string; // YYYY-MM
  value: number;
}

/** SIDRA's flat JSON: the first row names the columns; the month is the dimension called "Mês". */
export function parseSidra(body: unknown): MonthValue[] {
  if (!Array.isArray(body) || body.length < 1) throw new Error("SIDRA answered no rows");
  const header = body[0] as Record<string, string>;
  const dim = Object.keys(header).find((key) => /^D\dC$/.test(key) && /^Mês/i.test(header[key]));
  if (!dim) throw new Error("SIDRA rows have no month column");
  const out: MonthValue[] = [];
  for (const row of body.slice(1) as Record<string, string>[]) {
    const code = row[dim];
    const v = Number(row.V);
    if (!/^\d{6}$/.test(code ?? "") || row.V === undefined || !/^-?\d/.test(row.V) || !Number.isFinite(v)) continue;
    out.push({ month: `${code.slice(0, 4)}-${code.slice(4)}`, value: v });
  }
  return out.sort((a, b) => a.month.localeCompare(b.month));
}

const prevMonth = (ym: string) => {
  const [y, m] = ym.split("-").map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
};

export interface IpcaFit {
  a: number;
  b15: number;
  bPrev: number;
  sd: number;
  n: number;
}

/** Least squares for y = a + b15·x15 + bPrev·xPrev. */
export function fitIpca(rows: { y: number; x15: number; xPrev: number }[]): IpcaFit {
  const n = rows.length;
  if (n < 24) throw new Error(`Only ${n} months to fit`);
  const mean = (f: (r: (typeof rows)[0]) => number) => rows.reduce((s, r) => s + f(r), 0) / n;
  const my = mean((r) => r.y);
  const m1 = mean((r) => r.x15);
  const m2 = mean((r) => r.xPrev);
  let s11 = 0, s22 = 0, s12 = 0, s1y = 0, s2y = 0;
  for (const r of rows) {
    const d1 = r.x15 - m1, d2 = r.xPrev - m2, dy = r.y - my;
    s11 += d1 * d1; s22 += d2 * d2; s12 += d1 * d2; s1y += d1 * dy; s2y += d2 * dy;
  }
  const det = s11 * s22 - s12 * s12;
  if (Math.abs(det) < 1e-12) throw new Error("The fit is degenerate");
  const b15 = (s1y * s22 - s2y * s12) / det;
  const bPrev = (s2y * s11 - s1y * s12) / det;
  const a = my - b15 * m1 - bPrev * m2;
  const sse = rows.reduce((s, r) => s + (r.y - a - b15 * r.x15 - bPrev * r.xPrev) ** 2, 0);
  return { a, b15, bPrev, sd: Math.sqrt(sse / (n - 3)), n };
}

const url = (t: { table: number; variable: number }) => `${SIDRA}/t/${t.table}/n1/all/v/${t.variable}/p/last%2084/c315/7169`;

const reported = (cmp: Cmp, v: number, t: number) => (cmp === "gte" ? v >= t : cmp === "gt" ? v > t : cmp === "lte" ? v <= t : v < t);

export const ibgeIpca: Handler<IpcaParams> = {
  name: "ibge-ipca",
  match: matchIpca,
  async run(market, p): Promise<Finding> {
    const ipcaUrl = url(IPCA);
    const ipca15Url = url(IPCA15);
    const [ipca, ipca15] = await Promise.all([fetchJson<unknown>(ipcaUrl).then(parseSidra), fetchJson<unknown>(ipca15Url).then(parseSidra)]);
    const retrievedAt = new Date().toISOString();
    const want = `${CMP_WORDS[p.cmp]} ${p.threshold.toFixed(2)}%`;
    const csv = (rows: { month: string; ipca?: number; ipca15?: number }[]) =>
      ["month,ipca_pct,ipca15_pct", ...rows.map((r) => `${r.month},${r.ipca ?? ""},${r.ipca15 ?? ""}`)].join("\n");
    const allMonths = [...new Set([...ipca, ...ipca15].map((x) => x.month))].sort();
    const byMonth = (s: MonthValue[]) => new Map(s.map((x) => [x.month, x.value]));
    const I = byMonth(ipca);
    const I15 = byMonth(ipca15);
    const table = csv(allMonths.map((m) => ({ month: m, ipca: I.get(m), ipca15: I15.get(m) })));
    const sources = [
      { url: ipcaUrl, label: "IBGE SIDRA table 7060, IPCA monthly change (general index)", retrievedAt },
      { url: ipca15Url, label: "IBGE SIDRA table 7062, IPCA-15 monthly change (general index)", retrievedAt },
    ];

    const out = I.get(p.month);
    if (out !== undefined) {
      const yes = reported(p.cmp, out, p.threshold);
      return {
        pYes: yes ? 1 - P_FLOOR : P_FLOOR,
        facts: [`IBGE's SIDRA table 7060 shows the IPCA for ${p.month} at ${out.toFixed(2)}%.`],
        criterion: `Brazil's ${p.month} IPCA monthly change versus ${p.threshold.toFixed(2)}%.`,
        working: [`${p.month} is published: ${out.toFixed(2)}% is ${yes ? "" : "not "}${want}.`],
        sources,
        csv: table,
        csvName: `ibge-ipca-${p.month}.csv`,
        factKey: `ipca:${p.month}:out`,
      };
    }
    const x15 = I15.get(p.month);
    const prev = prevMonth(p.month);
    const xPrev = I.get(prev);
    if (xPrev === undefined) throw new Error(`SIDRA has no IPCA for ${prev} yet`);
    if (x15 === undefined) throw new NotYet(`The IPCA-15 for ${p.month} is not out yet`);

    const rows: { month: string; y: number; x15: number; xPrev: number }[] = [];
    for (const m of allMonths) {
      const y = I.get(m), a = I15.get(m), b = I.get(prevMonth(m));
      if (m < p.month && y !== undefined && a !== undefined && b !== undefined) rows.push({ month: m, y, x15: a, xPrev: b });
    }
    const fit = fitIpca(rows.slice(-FIT_MONTHS));
    const mean = fit.a + fit.b15 * x15 + fit.bPrev * xPrev;
    // A little wider than the residual spread, for the fit's own uncertainty.
    const sd = fit.sd * Math.sqrt(1 + 1 / fit.n);
    const raw = probReported(p.cmp, p.threshold, mean, sd, 0.01);
    // Monthly inflation misses have fatter tails than a normal curve: past 90% (or under 10%),
    // keep only half of the extra confidence.
    const tamed = raw > TAIL ? TAIL + (raw - TAIL) / 2 : raw < 1 - TAIL ? 1 - TAIL - (1 - TAIL - raw) / 2 : raw;
    const pYes = Math.min(1 - P_FLOOR, Math.max(P_FLOOR, tamed));

    return {
      pYes,
      facts: [
        `IBGE's SIDRA tables (read ${retrievedAt}) show the IPCA-15 for ${p.month} at ${x15.toFixed(2)}% and the IPCA for ${prev} at ${xPrev.toFixed(2)}%.`,
        `The IPCA-15 for ${p.month} covers roughly the second half of ${prev} and the first half of ${p.month}, so it carries about half of the month the IPCA will measure.`,
      ],
      criterion: `Brazil's ${p.month} IPCA monthly change, reported to 2 decimals, versus ${p.threshold.toFixed(2)}%.`,
      working: [
        `Fit over the last ${fit.n} months: IPCA = ${round(fit.a, 3)} + ${round(fit.b15, 3)} × IPCA-15 (same month) + ${round(fit.bPrev, 3)} × IPCA (previous month); residual sd ${round(fit.sd, 3)} points.`,
        `${p.month}: ${round(fit.a, 3)} + ${round(fit.b15, 3)} × ${x15} + ${round(fit.bPrev, 3)} × ${xPrev} = ${round(mean, 3)}%.`,
        `P(reported ${want}) with a 2-decimal report, N(${round(mean, 3)}, ${round(sd, 3)}): ${round(raw * 100)}%.`,
        ...(tamed !== raw ? [`Past 90% (or under 10%) only half of the extra confidence is kept, for fat tails: ${round(pYes * 100)}%.`] : []),
        `Model assumption: this month's miss from the fit is normal with the same spread as the past ${fit.n} months' misses.`,
        `Not in the fit: a change in Brazil's electricity tariff flag (ANEEL) between the IPCA-15 window and month end moves the IPCA without showing in the IPCA-15.`,
      ],
      sources,
      csv: table,
      csvName: `ibge-ipca-${p.month}.csv`,
      factKey: `ipca:${p.month}:ipca15=${x15}:prev=${xPrev}`,
      value: round(mean, 2),
      minChange: 0.03,
    };
  },
};
