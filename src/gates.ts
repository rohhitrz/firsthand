import type { EntryState } from "./delphi.ts";

export interface PriorSubmission {
  side: "yes" | "no" | null; // null when sent by another agent on the account (side unknown)
  factKey: string | null;
  at: string; // ISO
}

export interface GateInput {
  pYes: number;
  odds: number; // market odds of Yes, 0..1
  factKey: string;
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
  if (Math.abs(edge) < cfg.minEdge) reasons.push(`edge ${fmt(edge)} is under ${cfg.minEdge}`);
  if (conviction < cfg.minConviction) reasons.push(`conviction ${fmt(conviction)} is under ${cfg.minConviction}`);
  // The evidence must push the market toward the side we think is more likely.
  if (Math.abs(edge) >= cfg.minEdge && (edge > 0) !== (side === "yes")) {
    reasons.push(`evidence would push ${edge > 0 ? "up" : "down"} but our most likely side is ${side}`);
  }
  if (input.prior.length >= cfg.maxPerMarket) reasons.push(`already ${input.prior.length} submission(s) on this market (max ${cfg.maxPerMarket})`);
  if (input.prior.some((p) => p.side && p.side !== side)) reasons.push(`an earlier submission took the other side`);
  if (input.prior.some((p) => p.factKey === input.factKey)) reasons.push(`this fact (${input.factKey}) was already sent`);
  const last = input.prior.map((p) => Date.parse(p.at)).sort((a, b) => b - a)[0];
  const minHours = cfg.minHoursBetween ?? 12;
  if (last !== undefined && (input.now.getTime() - last) / 3_600_000 < minHours) {
    reasons.push(`last submission on this market was under ${minHours}h ago`);
  }
  return { submit: reasons.length === 0, side, edge, conviction, reasons };
}

function fmt(x: number): string {
  return x.toFixed(2);
}
