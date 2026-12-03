import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Our own readings of a value over time (e.g. the Wikipedia article count), kept because the
 * source only publishes the current value. One JSON line per reading in state/observations.jsonl.
 */

export const stateDir = (): string => process.env.FIRSTHAND_STATE_DIR ?? "state";
const FILE = () => join(stateDir(), "observations.jsonl");

export interface Observation {
  series: string;
  t: string; // ISO time of the reading
  v: number;
}

export function readObservations(series: string): Observation[] {
  if (!existsSync(FILE())) return [];
  const out: Observation[] = [];
  for (const line of readFileSync(FILE(), "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const o = JSON.parse(line) as Observation;
      if (o.series === series && typeof o.v === "number" && !Number.isNaN(Date.parse(o.t))) out.push(o);
    } catch {
      // a half-written line; skip it
    }
  }
  return out.sort((a, b) => Date.parse(a.t) - Date.parse(b.t));
}

/** Records a reading unless the last one for this series is under `minMinutes` old. */
export function recordObservation(o: Observation, minMinutes = 30): boolean {
  const last = readObservations(o.series).at(-1);
  if (last && Date.parse(o.t) - Date.parse(last.t) < minMinutes * 60_000) return false;
  if (!existsSync(stateDir())) mkdirSync(stateDir(), { recursive: true });
  appendFileSync(FILE(), JSON.stringify(o) + "\n");
  return true;
}

const SEEN = () => join(stateDir(), "seen-markets.json");

/**
 * Returns the market addresses not seen before, and with `save` (the watch) records them as seen.
 * With no list yet it returns null, so a fresh install doesn't flag the whole list as new; the
 * watch's first pass records it. `npm run markets` reads without saving, so a look by hand never
 * hides a new market from the watch.
 */
export function noteSeenMarkets(addresses: string[], opts: { save?: boolean } = {}): Set<string> | null {
  const save = opts.save ?? true;
  let seen: string[] | null = null;
  if (existsSync(SEEN())) {
    try {
      const parsed = JSON.parse(readFileSync(SEEN(), "utf8"));
      if (!Array.isArray(parsed)) throw new Error("not a list");
      seen = parsed.filter((x) => typeof x === "string");
    } catch (err) {
      console.error(`${SEEN()} could not be read (${(err as Error).message}); ${save ? "starting the list again" : "treating it as empty"}.`);
      seen = null;
    }
  }
  const known = new Set((seen ?? []).map((a) => a.toLowerCase()));
  const fresh = new Set(addresses.filter((a) => !known.has(a.toLowerCase())));
  if (save) {
    if (!existsSync(stateDir())) mkdirSync(stateDir(), { recursive: true });
    // Write a temporary file and rename it, so a crash mid-write never leaves half a list.
    const tmp = `${SEEN()}.tmp`;
    writeFileSync(tmp, JSON.stringify([...known, ...[...fresh].map((a) => a.toLowerCase())]));
    renameSync(tmp, SEEN());
  }
  return seen === null ? null : fresh;
}
