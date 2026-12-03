import { fetchJson } from "./http.ts";

export interface Market {
  address: string;
  question: string;
  delphiUrl?: string;
  category: string;
  marketTier?: string;
  status: string;
  odds: { yes: number; no: number };
  closesAt: string;
  evidenceCutoffAt: string;
  evidenceOpen: boolean;
  pots?: { judgement: string; settlement: string };
  potsRemaining?: { judgement: string; settlement: string };
  listedAt?: string;
  resolutionCriteria: string;
  dataSources: string[];
  settled: unknown;
}

export async function fetchMarkets(url: string): Promise<Market[]> {
  const data = await fetchJson<unknown>(url);
  const list = Array.isArray(data) ? data : (data as { markets?: unknown[] }).markets;
  if (!Array.isArray(list)) throw new Error("markets.json is not a list");
  return list.filter(isMarket);
}

function isMarket(m: unknown): m is Market {
  const x = m as Market;
  return (
    !!x &&
    typeof x.address === "string" &&
    /^0x[0-9a-fA-F]{40}$/.test(x.address) &&
    typeof x.question === "string" &&
    typeof x.odds?.yes === "number" &&
    typeof x.evidenceCutoffAt === "string"
  );
}

export interface TriageOptions {
  now?: Date;
  minOdds?: number;
  maxOdds?: number;
}

export type TriageReason = "evidence_closed" | "past_cutoff" | "odds_out_of_band" | null;

/** Why a market is not worth researching now, or null if it is. */
export function triageReason(m: Market, opts: TriageOptions = {}): TriageReason {
  const now = opts.now ?? new Date();
  if (!m.evidenceOpen || m.status !== "open") return "evidence_closed";
  if (now.getTime() >= Date.parse(m.evidenceCutoffAt)) return "past_cutoff";
  const lo = opts.minOdds ?? 0.15;
  const hi = opts.maxOdds ?? 0.85;
  if (m.odds.yes < lo || m.odds.yes > hi) return "odds_out_of_band";
  return null;
}

export function byCutoff(a: Market, b: Market): number {
  return Date.parse(a.evidenceCutoffAt) - Date.parse(b.evidenceCutoffAt);
}

// ---------- question parsing helpers shared by handlers ----------

const MONTHS: Record<string, number> = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, sept: 8, oct: 9, nov: 10, dec: 11,
};

/** "Dec 7, 2026" or "December 7, 2026" -> { y, m (0-based), d }. */
export function parseDateWords(s: string): { y: number; m: number; d: number } | null {
  const r = /\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sept?|Oct|Nov|Dec)[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4})\b/i.exec(s);
  if (!r) {
    // ISO form, as in "by 2026-12-08 23:59 UTC".
    const iso = /\b(20\d\d)-(\d{2})-(\d{2})\b/.exec(s);
    return iso ? { y: Number(iso[1]), m: Number(iso[2]) - 1, d: Number(iso[3]) } : null;
  }
  return { y: Number(r[3]), m: MONTHS[r[1].toLowerCase()], d: Number(r[2]) };
}

/** "12:00 UTC" -> minutes after midnight UTC. */
export function parseUtcTime(s: string): number | null {
  const r = /\b(\d{1,2}):(\d{2})\s*(UTC|GMT|Z)\b/i.exec(s);
  if (!r) return null;
  return Number(r[1]) * 60 + Number(r[2]);
}

/** Target instant from the question: date plus UTC time (default 12:00 UTC). */
export function parseTargetInstant(question: string, defaultMinutes = 12 * 60): Date | null {
  const d = parseDateWords(question);
  if (!d) return null;
  const mins = parseUtcTime(question) ?? defaultMinutes;
  return new Date(Date.UTC(d.y, d.m, d.d, 0, mins));
}

export type Comparator = "gte" | "gt" | "lte" | "lt";

/** Reads comparison words in a question or outcome label (whole words only). */
export function parseComparator(text: string): Comparator | null {
  const t = text.toLowerCase();
  if (/\b(or higher|or above|or more|or greater|at least|no less than)\b|≥|>=/.test(t)) return "gte";
  if (/\b(or lower|or below|or less|at most|no more than)\b|≤|<=/.test(t)) return "lte";
  if (/\b(below|under|less than|lower than|fewer than)\b/.test(t)) return "lt";
  if (/\b(above|over|more than|greater than|higher than|exceeds?|exceeding)\b/.test(t)) return "gt";
  return null;
}

/**
 * The percentage a market's question compares against. With one percentage in the question that is
 * it; with several, the one straight after a comparison word (or the Yes label's); otherwise null,
 * so a handler skips rather than take, say, last month's rate for the threshold.
 */
export function thresholdPercent(m: { question: string; resolutionCriteria?: string }): number | null {
  const all = (text: string) => [...text.matchAll(/(-?\d+(?:\.\d+)?)\s*%/g)].map((x) => Number(x[1]));
  const distinct = [...new Set(all(m.question))];
  if (distinct.length === 1) return distinct[0];
  if (distinct.length === 0) return null;
  const label = yesLabel(m.resolutionCriteria);
  const fromLabel = label ? [...new Set(all(label))] : [];
  if (fromLabel.length === 1 && distinct.includes(fromLabel[0])) return fromLabel[0];
  const after = [...m.question.matchAll(/(?:≥|≤|>=|<=|>|<|\b(?:or higher|or above|or more|or lower|or below|or less|at least|at most|above|over|below|under|more than|less than|greater than|higher than|lower than|exceeds?|exceeding|reach(?:es)?|hit|at)\b)\s*(-?\d+(?:\.\d+)?)\s*%/gi)].map((x) => Number(x[1]));
  const picked = [...new Set(after)];
  return picked.length === 1 ? picked[0] : null;
}

/** The text of the Yes outcome in the resolution criteria, e.g. `Yes, below 85 cm`. */
export function yesLabel(criteria: string | undefined): string | null {
  const m = /["“]Yes,\s*([^"”]+)["”]/i.exec(criteria ?? "");
  return m ? m[1].trim() : null;
}

/**
 * The market's comparison, from the Yes outcome label when there is one, else the question.
 * Returns null when the two disagree, so a handler skips rather than guess.
 */
export function marketComparator(m: { question: string; resolutionCriteria?: string }): Comparator | null {
  const fromQuestion = parseComparator(m.question);
  const label = yesLabel(m.resolutionCriteria);
  const fromLabel = label ? parseComparator(label) : null;
  if (fromLabel && fromQuestion && fromLabel !== fromQuestion) return null;
  return fromLabel ?? fromQuestion;
}
