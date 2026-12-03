import { round } from "../calc.ts";
import { fetchJson } from "../http.ts";
import { yesLabel, type Market } from "../markets.ts";
import type { Finding, Handler } from "./types.ts";

/**
 * Formula 1 head-to-head standings markets ("Will Lando Norris finish ahead of George Russell in the
 * 2026 F1 drivers' standings…", "Will McLaren finish ahead of Red Bull in the final 2026 F1
 * constructors' standings…"). Source: the Jolpica F1 API, the continuation of the Ergast results
 * database, which mirrors the official classification. The current points gap is exact; the
 * remaining races are modelled by replaying both sides' points from the same recent rounds.
 */

export const BASE = "https://api.jolpi.ca/ergast/f1";
const P_FLOOR = 0.03;
/** Recent Grands Prix used as the guide to the remaining ones. */
const RECENT_ROUNDS = 12;

export interface F1Params {
  kind: "drivers" | "constructors";
  season: number;
  a: string;
  b: string;
}

export function matchF1(m: Pick<Market, "question"> & { resolutionCriteria?: string }): F1Params | null {
  const r = /\bWill (.+?) finish ahead of (.+?) in the (?:final )?(20\d\d) (?:F1|Formula 1|Formula One) (drivers'?|constructors'?) (?:championship )?standings\b/i.exec(m.question);
  if (!r) return null;
  const p: F1Params = { kind: r[4].toLowerCase().startsWith("driver") ? "drivers" : "constructors", season: Number(r[3]), a: r[1].trim(), b: r[2].trim() };
  // If the Yes label names one side, it must be the first one.
  const label = yesLabel(m.resolutionCriteria);
  if (label) {
    const l = norm(label);
    const ia = l.indexOf(lastWord(p.a));
    const ib = l.indexOf(lastWord(p.b));
    if (ib >= 0 && (ia < 0 || ib < ia)) return null;
  }
  return p;
}

export const norm = (s: string) =>
  s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
const lastWord = (s: string) => norm(s).split(" ").at(-1) ?? "";

// ---------- Ergast shapes ----------

interface ErgDriver {
  driverId: string;
  givenName: string;
  familyName: string;
}
interface ErgConstructor {
  constructorId: string;
  name: string;
}
interface Standing {
  position?: string;
  points: string;
  wins: string;
  Driver?: ErgDriver;
  Constructor?: ErgConstructor;
}
interface StandingsBody {
  MRData: { StandingsTable: { StandingsLists: { season: string; round: string; DriverStandings?: Standing[]; ConstructorStandings?: Standing[] }[] } };
}
interface ResultRow {
  position: string;
  points: string;
}
interface Race {
  round: string;
  raceName: string;
  date: string;
  time?: string;
  Sprint?: { date: string; time?: string };
  Results?: ResultRow[];
  SprintResults?: ResultRow[];
}
interface RacesBody {
  MRData: { total?: string; RaceTable: { Races: Race[] } };
}

export interface Side {
  id: string;
  name: string;
  points: number;
  wins: number;
}

/** Finds one entry whose name matches; throws when none or several do. */
export function pickSide(rows: Standing[], wanted: string): Side {
  const w = norm(wanted);
  const named = rows.map((r) => ({
    r,
    full: norm(r.Driver ? `${r.Driver.givenName} ${r.Driver.familyName}` : (r.Constructor?.name ?? "")),
    last: r.Driver ? norm(r.Driver.familyName) : null,
  }));
  let hits = named.filter((x) => x.full === w);
  if (!hits.length) hits = named.filter((x) => (x.last ? x.last === lastWord(wanted) : x.full.startsWith(w) || w.startsWith(x.full)));
  if (hits.length !== 1) throw new Error(`${hits.length ? "Several" : "No"} standings entries match "${wanted}"`);
  const r = hits[0].r;
  return {
    id: r.Driver?.driverId ?? r.Constructor!.constructorId,
    name: r.Driver ? `${r.Driver.givenName} ${r.Driver.familyName}` : r.Constructor!.name,
    points: Number(r.points),
    wins: Number(r.wins),
  };
}

/** Points and best finishing position per round, summed over a team's cars. */
export function perRound(races: Race[], key: "Results" | "SprintResults"): Map<number, { pts: number; win: boolean }> {
  const out = new Map<number, { pts: number; win: boolean }>();
  for (const race of races) {
    const rows = race[key] ?? [];
    if (!rows.length) continue;
    out.set(Number(race.round), {
      pts: rows.reduce((s, x) => s + Number(x.points || 0), 0),
      win: rows.some((x) => x.position === "1"),
    });
  }
  return out;
}

/** Joint outcomes of one event: points difference (A minus B) and wins difference, with weights. */
export type Dist = Map<string, number>;
const k = (d: number, w: number) => `${d}|${w}`;

/** Replays each past round as one possible outcome for a remaining event, both sides from the same round. */
export function eventDist(a: Map<number, { pts: number; win: boolean }>, b: Map<number, { pts: number; win: boolean }>, rounds: number[], countWins: boolean): Dist {
  const d: Dist = new Map();
  for (const r of rounds) {
    const x = a.get(r) ?? { pts: 0, win: false };
    const y = b.get(r) ?? { pts: 0, win: false };
    const key = k(x.pts - y.pts, countWins ? Number(x.win) - Number(y.win) : 0);
    d.set(key, (d.get(key) ?? 0) + 1 / rounds.length);
  }
  return d;
}

export function convolve(x: Dist, y: Dist): Dist {
  const out: Dist = new Map();
  for (const [kx, px] of x) {
    const [dx, wx] = kx.split("|").map(Number);
    for (const [ky, py] of y) {
      const [dy, wy] = ky.split("|").map(Number);
      const key = k(dx + dy, wx + wy);
      out.set(key, (out.get(key) ?? 0) + px * py);
    }
  }
  return out;
}

/** P(A ends ahead): more points, or level on points with more wins; a full tie counts half. */
export function pAhead(gap: number, winsGap: number, remaining: Dist): number {
  let p = 0;
  for (const [key, w] of remaining) {
    const [d, wd] = key.split("|").map(Number);
    const g = gap + d;
    const wg = winsGap + wd;
    p += g > 0 ? w : g < 0 ? 0 : wg > 0 ? w : wg < 0 ? 0 : w / 2;
  }
  return p;
}

const raceStart = (r: Race) => Date.parse(`${r.date}T${r.time ?? "12:00:00Z"}`);

export const f1Standings: Handler<F1Params> = {
  name: "f1-standings",
  match: matchF1,
  async run(market, p, now): Promise<Finding> {
    const standingsUrl = `${BASE}/${p.season}/${p.kind === "drivers" ? "driverstandings" : "constructorstandings"}/`;
    const st = await fetchJson<StandingsBody>(standingsUrl);
    const list = st.MRData.StandingsTable.StandingsLists[0];
    if (!list) throw new Error(`No ${p.season} standings yet`);
    const rows = (p.kind === "drivers" ? list.DriverStandings : list.ConstructorStandings) ?? [];
    const A = pickSide(rows, p.a);
    const B = pickSide(rows, p.b);
    const doneRound = Number(list.round);

    const scheduleUrl = `${BASE}/${p.season}/races/?limit=100`;
    const schedule = (await fetchJson<RacesBody>(scheduleUrl)).MRData.RaceTable.Races;
    const left = schedule.filter((r) => Number(r.round) > doneRound);
    for (const r of left) {
      // Mid-weekend the standings may or may not hold that round's sprint or race yet.
      if (raceStart(r) <= now.getTime() || (r.Sprint && Date.parse(`${r.Sprint.date}T${r.Sprint.time ?? "12:00:00Z"}`) <= now.getTime())) {
        throw new Error(`Round ${r.round} (${r.raceName}) has started but the standings are still after round ${doneRound}`);
      }
    }
    const sprintsLeft = left.filter((r) => r.Sprint).length;

    const seg = p.kind === "drivers" ? "drivers" : "constructors";
    const get = (id: string, what: "results" | "sprint") => fetchJson<RacesBody>(`${BASE}/${p.season}/${seg}/${id}/${what}/?limit=100`);
    const [aRes, bRes, aSpr, bSpr] = await Promise.all([get(A.id, "results"), get(B.id, "results"), get(A.id, "sprint"), get(B.id, "sprint")]);
    const aRace = perRound(aRes.MRData.RaceTable.Races, "Results");
    const bRace = perRound(bRes.MRData.RaceTable.Races, "Results");
    const aSprint = perRound(aSpr.MRData.RaceTable.Races, "SprintResults");
    const bSprint = perRound(bSpr.MRData.RaceTable.Races, "SprintResults");

    // The round-by-round rows must add up to the standings, or something is missing.
    for (const [side, race, sprint] of [[A, aRace, aSprint], [B, bRace, bSprint]] as const) {
      let sum = 0;
      for (const [r, x] of race) if (r <= doneRound) sum += x.pts;
      for (const [r, x] of sprint) if (r <= doneRound) sum += x.pts;
      if (Math.abs(sum - side.points) > 0.5) throw new Error(`${side.name}'s round results add up to ${sum} points, but the standings say ${side.points}`);
    }

    const allRounds = [...new Set([...aRace.keys(), ...bRace.keys()])].filter((r) => r <= doneRound).sort((x, y) => x - y);
    const recent = allRounds.slice(-RECENT_ROUNDS);
    const sprintRounds = [...new Set([...aSprint.keys(), ...bSprint.keys()])].filter((r) => r <= doneRound);
    if (left.length && recent.length < 6) throw new Error(`Only ${recent.length} Grands Prix so far to model from`);
    if (sprintsLeft && sprintRounds.length < 2) throw new Error(`Only ${sprintRounds.length} sprints so far to model from`);

    const raceD = eventDist(aRace, bRace, recent, true);
    let rest: Dist = new Map([[k(0, 0), 1]]);
    for (let i = 0; i < left.length; i++) rest = convolve(rest, raceD);
    if (sprintsLeft) {
      const sprintD = eventDist(aSprint, bSprint, sprintRounds, false);
      for (let i = 0; i < sprintsLeft; i++) rest = convolve(rest, sprintD);
    }
    const gap = A.points - B.points;
    const winsGap = A.wins - B.wins;
    const raw = pAhead(gap, winsGap, rest);
    // Settled already when the gap is more than the most points still on offer (a win, plus a
    // fastest-lap point should one still be given; both cars for constructors).
    const most = left.length * (p.kind === "drivers" ? 26 : 44) + sprintsLeft * (p.kind === "drivers" ? 8 : 15);
    const clinched = left.length > 0 && Math.abs(gap) > most;
    // Otherwise shrink a little toward 50% for the small sample of rounds.
    const n = recent.length;
    const shrunk = clinched ? (gap > 0 ? 1 : 0) : left.length ? (raw * n + 0.5) / (n + 1) : raw;
    const pYes = Math.min(1 - P_FLOOR, Math.max(P_FLOOR, shrunk));

    const retrievedAt = new Date().toISOString();
    const last = schedule.find((r) => Number(r.round) === doneRound);
    const table = p.kind === "drivers" ? "drivers'" : "constructors'";
    const facts: string[] = [
      `After round ${doneRound}${last ? ` (${last.raceName}, ${last.date})` : ""} of ${p.season}, the ${table} standings show ${A.name} on ${A.points} points (${A.wins} wins) and ${B.name} on ${B.points} (${B.wins} wins): ${A.name} ${gap >= 0 ? `ahead by ${gap}` : `behind by ${-gap}`}.`,
      left.length
        ? `Left before the standings are final: ${left.map((r) => `${r.raceName} (round ${r.round}, ${r.date}${r.Sprint ? ", with a sprint" : ""})`).join("; ")}.`
        : `No rounds are left; these are the final standings.`,
    ];
    const working: string[] = [];
    if (left.length) {
      const diffs = recent.map((r) => `R${r} ${(aRace.get(r)?.pts ?? 0) - (bRace.get(r)?.pts ?? 0) >= 0 ? "+" : ""}${(aRace.get(r)?.pts ?? 0) - (bRace.get(r)?.pts ?? 0)}`);
      working.push(
        `${A.name} minus ${B.name}, Grand Prix points in each of the last ${recent.length} rounds: ${diffs.join(", ")}.`,
        `Each remaining Grand Prix is replayed as one of those rounds, both sides taken from the same round${sprintsLeft ? `; each remaining sprint as one of the ${sprintRounds.length} sprints so far` : ""}. ${A.name} ends ahead in ${round(raw * 100)}% of the combinations (starting ${gap >= 0 ? "+" : ""}${gap}).`,
        clinched
          ? `At most ${most} points are left for either side, under the ${Math.abs(gap)}-point gap, so the order is settled.`
          : `Small-sample shrink toward 50%: (${round(raw, 3)} × ${n} + 0.5) / (${n} + 1) = ${round(pYes * 100)}%.`,
        `Model assumption: the remaining rounds look like the last ${recent.length}, and a tie on points is split by wins, then counted as a coin flip (the official countback goes on to second places and below).`,
      );
    } else {
      working.push(`Final standings: ${A.name} ${gap > 0 || (gap === 0 && winsGap > 0) ? "is" : "is not"} ahead of ${B.name}.`);
    }

    const csv = [
      "round,race,a_points,b_points,a_won,b_won,sprint_a_points,sprint_b_points",
      ...allRounds.map((r) => {
        const race = schedule.find((x) => Number(x.round) === r);
        return [r, `"${race?.raceName ?? ""}"`, aRace.get(r)?.pts ?? 0, bRace.get(r)?.pts ?? 0, aRace.get(r)?.win ? 1 : 0, bRace.get(r)?.win ? 1 : 0, aSprint.get(r)?.pts ?? "", bSprint.get(r)?.pts ?? ""].join(",");
      }),
    ].join("\n");

    return {
      pYes,
      facts,
      criterion: `Whether ${A.name} is above ${B.name} in the final ${p.season} F1 ${table} standings (the market settles on formula1.com).`,
      working,
      sources: [
        { url: standingsUrl, label: `Jolpica F1 API (Ergast-compatible results database), ${p.season} ${table} standings after round ${doneRound}`, retrievedAt },
        { url: `${BASE}/${p.season}/${seg}/${A.id}/results/`, label: `Jolpica F1 API, ${A.name} ${p.season} race results`, retrievedAt },
      ],
      csv,
      csvName: `f1-${p.season}-${A.id}-vs-${B.id}.csv`,
      factKey: `f1:${p.kind}:${p.season}:${A.id}-${B.id}:after=${doneRound}`,
      value: gap,
      minChange: 1,
    };
  },
};
