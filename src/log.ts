import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const runsDir = (): string => process.env.FIRSTHAND_RUNS_DIR ?? "runs";

export type LogEvent =
  | { type: "api"; route: string; status: number; requestId?: string | null; ms: number; error?: unknown }
  | { type: "source"; url: string; status: number; ms: number; error?: string }
  | {
      type: "submission";
      market: string;
      handler: string;
      side: "yes" | "no";
      pYes: number;
      odds: number;
      factKey: string;
      value?: number | null;
      id: string | null;
      status: string;
      code?: string;
      dry: boolean;
    }
  | { type: "result"; id: string; market: string; status: string; verdict?: string; reason?: string; amount?: string; bountyState?: string; zeroPayReason?: string }
  | { type: "skip"; market: string; handler?: string; reason: string; factKey?: string; http429?: boolean }
  | { type: "note"; message: string };

export type Logged = LogEvent & { ts: string };

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

export function log(event: LogEvent): void {
  const dir = runsDir();
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const line = JSON.stringify({ ts: new Date().toISOString(), ...event });
  appendFileSync(join(dir, `${today()}.jsonl`), line + "\n");
}

/** Every event from every run file, oldest first. The local log is the state store. */
export function readLog(dir = runsDir()): Logged[] {
  if (!existsSync(dir)) return [];
  const out: Logged[] = [];
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".jsonl")).sort()) {
    for (const line of readFileSync(join(dir, f), "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line) as Logged);
      } catch {
        // a half-written line from an interrupted run; skip it
      }
    }
  }
  return out;
}

export type SubmissionEvent = Extract<Logged, { type: "submission" }>;
export type ResultEvent = Extract<Logged, { type: "result" }>;

export function liveSubmissions(events: Logged[]): SubmissionEvent[] {
  return events.filter((e): e is SubmissionEvent => e.type === "submission" && !e.dry && e.id !== null);
}

export function latestResults(events: Logged[]): Map<string, ResultEvent> {
  const m = new Map<string, ResultEvent>();
  for (const e of events) if (e.type === "result") m.set(e.id, e);
  return m;
}
