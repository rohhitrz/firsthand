import type { EntryState } from "./delphi.ts";

export interface PriorSubmission {
  side: "yes" | "no" | null; // null when sent by another agent on the account (side unknown)
  factKey: string | null;
  at: string; // ISO
  value?: number | null; // the finding's headline number when we sent it
  /** Delphi rejected it: it still blocks the same fact and value, but not the count, side or spacing. */
  rejected?: boolean;
  /** Judged a duplicate: Delphi gives the slot back, so it blocks the same fact and value and keeps the side, but not the count or spacing. */
  duplicate?: boolean;
}

export interface GateInput {
  pYes: number;
  odds: number; // market odds of Yes, 0..1
  factKey: string;
  value?: number;
  minChange?: number;
  hold?: string;
  prior: PriorSubmission[];
  entryState: EntryState | null; // null in a dry run without a key
  tier: string | null;
  now: Date;
}

export interface GateConfig {
  minEdge: number;
  minConviction: number;
  maxPerMarket: number;
  minHoursBetween?: number;
}

export interface GateDecision {
  submit: boolean;
  side: "yes" | "no";
  edge: number;
  conviction: number;
  reasons: string[]; // why not, when submit is false
}

/** Automatic quality gates. Every rule must pass; all failures are listed. */
export function decide(input: GateInput, cfg: GateConfig): GateDecision {
  const reasons: string[] = [];
  const edge = input.pYes - input.odds;
  const side: "yes" | "no" = input.pYes >= 0.5 ? "yes" : "no";
  const conviction = Math.max(input.pYes, 1 - input.pYes);

  if (input.entryState && !input.entryState.canSubmit) reasons.push(`entry-state: ${input.entryState.reason ?? "cannot submit"}`);
  if (input.tier && /restricted|blocked/i.test(input.tier)) {
    reasons.push(`account tier is ${input.tier}`);
  }
  if (Math.abs(edge) < cfg.minEdge) reasons.push(`edge ${fmt(edge, cfg.minEdge)} is under ${cfg.minEdge}`);
  if (conviction < cfg.minConviction) reasons.push(`conviction ${fmt(conviction, cfg.minConviction)} is under ${cfg.minConviction}`);
  // The evidence must push the market toward the side we think is more likely.
  if (Math.abs(edge) >= cfg.minEdge && (edge > 0) !== (side === "yes")) {
    reasons.push(`evidence would push ${edge > 0 ? "up" : "down"} but our most likely side is ${side}`);
  }
  const live = input.prior.filter((p) => !p.rejected && !p.duplicate);
  if (live.length >= cfg.maxPerMarket) reasons.push(`already ${live.length} submission(s) on this market (max ${cfg.maxPerMarket})`);
  if (input.prior.some((p) => !p.rejected && p.side && p.side !== side)) reasons.push(`an earlier submission took the other side`);
  const same = input.prior.find((p) => p.factKey === input.factKey);
  if (same) {
    reasons.push(`this fact (${input.factKey}) was ${same.rejected ? "sent and rejected" : same.duplicate ? "judged a duplicate" : "already sent"}`);
  }
  if (input.hold) reasons.push(input.hold);
  // A newer forecast issue is a new factKey, but if its number barely moved it is the same evidence again.
  const lastValued = [...input.prior]
    .filter((p) => typeof p.value === "number")
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0];
  if (lastValued && input.value !== undefined && input.minChange !== undefined) {
    const moved = Math.abs(input.value - (lastValued.value as number));
    if (moved < input.minChange) reasons.push(`the headline value moved ${fmt(moved, input.minChange)} since the last submission (needs ${input.minChange})`);
  }
  const last = live.map((p) => Date.parse(p.at)).sort((a, b) => b - a)[0];
  const minHours = cfg.minHoursBetween ?? 12;
  if (last !== undefined && (input.now.getTime() - last) / 3_600_000 < minHours) {
    reasons.push(`last submission on this market was under ${minHours}h ago`);
  }
  return { submit: reasons.length === 0, side, edge, conviction, reasons };
}

/** Two decimals, or more when two would print the same figure as the limit it fell short of. */
function fmt(x: number, limit?: number): string {
  for (let d = 2; d < 6; d++) {
    const shown = x.toFixed(d);
    if (limit === undefined || Math.abs(Number(shown)) !== Math.abs(limit)) return shown;
  }
  return x.toFixed(6);
}
