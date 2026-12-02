import { round } from "../calc.ts";
import { fetchJson, fetchText } from "../http.ts";
import { parseDateWords, parseUtcTime, type Market } from "../markets.ts";
import type { Finding, Handler } from "./types.ts";

/**
 * Software release markets ("Will Go 1.27.5 be released by Dec 8?"). Reads the project's own
 * release record. Already out -> near certain. Otherwise: the published patch schedule when the
 * project has one (Kubernetes), else the gaps between recent patch releases in the same line.
 */

const P_FLOOR = 0.03;

export type Version = [number, number, number];

export interface Release {
  version: Version;
  date: Date;
}

export function parseVersion(s: string): Version | null {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(s);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

export function cmpVersion(a: Version, b: Version): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

export const fmtVersion = (v: Version): string => v.join(".");

interface Project {
  key: string;
  label: string;
  pattern: RegExp; // captures the version right after the project name
  recordUrl: string; // human-readable primary record
  fetch: (token: string | null) => Promise<Release[]>;
  schedule?: (target: Version) => Promise<{ targetDate: Date; url: string } | null>;
}

// ---------- parsers for each record (pure, tested) ----------

/** go.dev/doc/devel/release: "go1.27.5 (released 2026-12-03)". */
export function parseGoReleasePage(html: string): Release[] {
  const out: Release[] = [];
  for (const m of html.matchAll(/go(\d+\.\d+(?:\.\d+)?)\s*\(released\s+(\d{4}-\d{2}-\d{2})\)/g)) {
    const parts = m[1].split(".").map(Number);
    const v: Version = [parts[0], parts[1], parts[2] ?? 0];
    out.push({ version: v, date: new Date(`${m[2]}T00:00:00Z`) });
  }
  return out;
}

/** nodejs.org/dist/index.json: [{ version: "v26.14.0", date: "2026-11-25" }]. */
export function parseNodeIndex(list: { version: string; date: string }[]): Release[] {
  return list
    .map((r) => ({ version: parseVersion(r.version), date: new Date(`${r.date}T00:00:00Z`) }))
    .filter((r): r is Release => r.version !== null);
}

/** GitHub releases API: [{ tag_name, published_at, draft, prerelease }]. Prereleases skipped. */
export function parseGithubReleases(list: { tag_name: string; published_at: string | null; draft?: boolean; prerelease?: boolean }[]): Release[] {
  return list
    .filter((r) => !r.draft && !r.prerelease && r.published_at && !/-(alpha|beta|rc)/i.test(r.tag_name))
    .map((r) => ({ version: parseVersion(r.tag_name), date: new Date(r.published_at!) }))
    .filter((r): r is Release => r.version !== null);
}

/**
 * kubernetes/website data/releases/schedule.yaml: the targetDate of the patch entry for `target`.
 * Reads only the YAML list item that holds `release: <target>`, never a neighbouring entry's date.
 */
export function parseK8sSchedule(yaml: string, target: Version): Date | null {
  const lines = yaml.split("\n");
  const v = fmtVersion(target).replace(/\./g, "\\.");
  const re = new RegExp(`^(\\s*)(-\\s+)?release:\\s*"?${v}"?\\s*(#.*)?$`);
  const i = lines.findIndex((l) => re.test(l));
  if (i < 0) return null;
  const m = re.exec(lines[i])!;
  const keyCol = m[1].length + (m[2]?.length ?? 0); // column where this item's keys start
  const isKeyLine = (l: string) => l.length > keyCol && /^\s*$/.test(l.slice(0, keyCol)) && /^[A-Za-z]/.test(l.slice(keyCol));
  const startsItem = (l: string) => {
    const d = /^(\s*)-(\s+)\S/.exec(l);
    return d !== null && d[1].length + 1 + d[2].length === keyCol;
  };
  const block = [lines[i]];
  if (!m[2]) {
    for (let j = i - 1; j >= 0; j--) {
      const l = lines[j];
      if (startsItem(l)) { block.push(l); break; }
      if (!isKeyLine(l)) break;
      block.push(l);
    }
  }
  for (let j = i + 1; j < lines.length; j++) {
    const l = lines[j];
    if (startsItem(l) || !isKeyLine(l)) break;
    block.push(l);
  }
  for (const l of block) {
    const d = /targetDate:\s*"?(\d{4}-\d{2}-\d{2})/.exec(l);
    if (d) return new Date(`${d[1]}T00:00:00Z`);
  }
  return null;
}

/**
 * P(a scheduled patch lands by the deadline). Kubernetes patches usually ship on the target date,
 * occasionally a day or two late, so a target on the deadline day itself is much less safe.
 */
export function scheduledProbability(targetDate: Date, deadline: Date): number {
  const marginDays = (deadline.getTime() - targetDate.getTime()) / 86_400_000; // target is 00:00Z of its day
  // Patches go out during US working hours, so a deadline before ~18:00 UTC on the target day
  // will usually be missed.
  if (marginDays < 0.75) return 0.08;
  if (marginDays < 1) return 0.6;
  if (marginDays < 2) return 0.75;
  return 0.85;
}

function gh(repo: string): (token: string | null) => Promise<Release[]> {
  return async (token) => {
    const headers: Record<string, string> = { Accept: "application/vnd.github+json" };
    if (token) headers.Authorization = `Bearer ${token}`;
    const list = await fetchJson<{ tag_name: string; published_at: string | null; draft?: boolean; prerelease?: boolean }[]>(
      `https://api.github.com/repos/${repo}/releases?per_page=100`,
      { headers },
    );
    return parseGithubReleases(list);
  };
}

const K8S_SCHEDULE = "https://raw.githubusercontent.com/kubernetes/website/main/data/releases/schedule.yaml";

export const PROJECTS: Project[] = [
  {
    key: "go",
    label: "Go",
    pattern: /\b(?:go|golang)\s*v?(\d+\.\d+\.\d+)/i,
    recordUrl: "https://go.dev/doc/devel/release",
    fetch: async () => parseGoReleasePage(await fetchText("https://go.dev/doc/devel/release")),
  },
  {
    key: "node",
    label: "Node.js",
    pattern: /\bnode(?:\.js|js)?\s*v?(\d+\.\d+\.\d+)/i,
    recordUrl: "https://nodejs.org/dist/index.json",
    fetch: async () => parseNodeIndex(await fetchJson("https://nodejs.org/dist/index.json")),
  },
  {
    key: "kubernetes",
    label: "Kubernetes",
    pattern: /\b(?:kubernetes|k8s)\s*v?(\d+\.\d+\.\d+)/i,
    recordUrl: "https://github.com/kubernetes/kubernetes/releases",
    fetch: gh("kubernetes/kubernetes"),
    schedule: async (target) => {
      const d = parseK8sSchedule(await fetchText(K8S_SCHEDULE), target);
      return d ? { targetDate: d, url: K8S_SCHEDULE } : null;
    },
  },
  {
    key: "bun",
    label: "Bun",
    pattern: /\bbun(?:-v|\s*v?)(\d+\.\d+\.\d+)/i,
    recordUrl: "https://github.com/oven-sh/bun/releases",
    fetch: gh("oven-sh/bun"),
  },
];

export interface ReleaseParams {
  project: string;
  target: Version;
  orLater: boolean;
  deadline: Date;
}

export function matchRelease(question: string): ReleaseParams | null {
  if (!/\b(release|released|ship|shipped|publish|published|tagged|available)\b/i.test(question)) return null;
  for (const p of PROJECTS) {
    const m = p.pattern.exec(question);
    if (!m) continue;
    const target = parseVersion(m[1]);
    const d = parseDateWords(question);
    if (!target || !d) return null;
    const after = question.slice(m.index + m[0].length, m.index + m[0].length + 25);
    const orLater = /^\s*(\+|or (later|higher|newer|above)|and (later|above))/i.test(after);
    const mins = parseUtcTime(question);
    // "by Dec 8" = through the end of Dec 8 UTC unless the question names a time.
    const deadline = new Date(Date.UTC(d.y, d.m, d.d, 0, mins ?? 24 * 60 - 1, mins === null ? 59 : 0));
    return { project: p.key, target, orLater, deadline };
  }
  return null;
}

// ---------- model ----------

export interface ReleaseModel {
  released: Release | null; // a qualifying release, if out already
  latestInLine: Release | null;
  stepsNeeded: number;
  gapsDays: number[];
  elapsedDays: number;
  windowDays: number;
  scheduled: Date | null;
  pOne: number;
  pYes: number;
}

/**
 * Days between consecutive releases in one line, newest last. The line is major.minor for a
 * patch target (1.27.5), or the whole major for a minor target (26.14.0, e.g. Node's cadence).
 */
export function lineGaps(releases: Release[], major: number, minor: number | null, keep = 10): { line: Release[]; gaps: number[] } {
  const line = releases
    .filter((r) => r.version[0] === major && (minor === null || r.version[1] === minor))
    .sort((a, b) => a.date.getTime() - b.date.getTime());
  const gaps: number[] = [];
  for (let i = 1; i < line.length; i++) gaps.push((line[i].date.getTime() - line[i - 1].date.getTime()) / 86_400_000);
  return { line, gaps: gaps.slice(-keep) };
}

/**
 * P(next release lands within the window) from past gaps, conditioned on the time already
 * elapsed since the last one: among gaps longer than `elapsed`, the share ending by elapsed + window.
 * Half-count smoothing keeps it off 0 and 1 with few gaps.
 */
export function cadenceProbability(gaps: number[], elapsed: number, window: number): number {
  const longer = gaps.filter((g) => g > elapsed);
  if (longer.length === 0) {
    // Already later than every past gap: a release is overdue but not certain.
    return window >= 1 ? 0.5 : 0.25;
  }
  const hit = longer.filter((g) => g <= elapsed + window).length;
  return (hit + 0.5) / (longer.length + 1);
}

export function releaseModel(p: ReleaseParams, releases: Release[], now: Date, scheduled: Date | null): ReleaseModel {
  const qualifies = (r: Release) =>
    p.orLater
      ? r.version[0] === p.target[0] && cmpVersion(r.version, p.target) >= 0
      : cmpVersion(r.version, p.target) === 0;
  const released = releases.filter((r) => qualifies(r) && r.date.getTime() <= p.deadline.getTime()).sort((a, b) => a.date.getTime() - b.date.getTime())[0] ?? null;
  const byMajor = p.target[2] === 0;
  const { line, gaps } = lineGaps(releases, p.target[0], byMajor ? null : p.target[1]);
  const latestInLine = line[line.length - 1] ?? null;
  const stepsNeeded = latestInLine
    ? Math.max(0, byMajor ? p.target[1] - latestInLine.version[1] : p.target[2] - latestInLine.version[2])
    : 1;
  const elapsedDays = latestInLine ? (now.getTime() - latestInLine.date.getTime()) / 86_400_000 : 0;
  const windowDays = Math.max(0, (p.deadline.getTime() - now.getTime()) / 86_400_000);

  let pOne: number;
  let pYes: number;
  if (released) {
    pOne = 1;
    pYes = 1 - P_FLOOR;
  } else if (windowDays <= 0) {
    pOne = 0;
    pYes = P_FLOOR;
  } else if (scheduled) {
    pOne = scheduledProbability(scheduled, p.deadline);
    pYes = p.orLater || stepsNeeded <= 1 ? pOne : pOne * 0.3;
  } else {
    pOne = gaps.length >= 3 ? cadenceProbability(gaps, elapsedDays, windowDays) : 0.5;
    // An exact version needs every step before it too; "or later" needs only one release.
    pYes = p.orLater ? pOne : pOne ** Math.max(1, stepsNeeded);
  }
  pYes = Math.min(1 - P_FLOOR, Math.max(P_FLOOR, pYes));
  return { released, latestInLine, stepsNeeded, gapsDays: gaps, elapsedDays, windowDays, scheduled, pOne, pYes };
}

const day = (d: Date) => d.toISOString().slice(0, 10);

export const releases: Handler<ReleaseParams> = {
  name: "releases",
  match: (m: Market) => matchRelease(m.question),
  async run(market, p, now): Promise<Finding> {
    const project = PROJECTS.find((x) => x.key === p.project)!;
    const token = process.env.GITHUB_TOKEN?.trim() || null;
    const list = await project.fetch(token);
    if (list.length === 0) throw new Error(`No releases parsed from ${project.recordUrl}`);
    let sched: { targetDate: Date; url: string } | null = null;
    if (project.schedule) {
      try {
        sched = await project.schedule(p.target);
      } catch {
        sched = null;
      }
    }
    const retrievedAt = new Date().toISOString();
    const m = releaseModel(p, list, now, sched?.targetDate ?? null);
    const target = `${project.label} ${fmtVersion(p.target)}${p.orLater ? " or later" : ""}`;
    const lineLabel = p.target[2] === 0 ? `${p.target[0]}.x` : `${p.target[0]}.${p.target[1]}.x`;
    const facts: string[] = [];
    const working: string[] = [];

    if (m.released) {
      facts.push(`${project.label} ${fmtVersion(m.released.version)} is in the project's release record, dated ${day(m.released.date)}, before the market's deadline (${p.deadline.toISOString()}).`);
      working.push(`Qualifying release found: ${fmtVersion(m.released.version)} on ${day(m.released.date)} ≤ ${day(p.deadline)}.`);
    } else {
      const latest = m.latestInLine;
      facts.push(
        latest
          ? `As of ${retrievedAt}, the latest ${project.label} ${lineLabel} release in the project's record is ${fmtVersion(latest.version)}, dated ${day(latest.date)} (${round(m.elapsedDays, 1)} days ago); ${fmtVersion(p.target)} is not listed.`
          : `As of ${retrievedAt}, the project's record lists no ${project.label} ${lineLabel} release.`,
      );
      if (m.scheduled) {
        facts.push(`The published patch schedule targets ${fmtVersion(p.target)} for ${day(m.scheduled)}, ${m.scheduled.getTime() <= p.deadline.getTime() ? "on or before" : "after"} the market's deadline (${day(p.deadline)}).`);
        working.push(`Schedule target ${day(m.scheduled)} vs deadline ${day(p.deadline)} → P(one release in time) = ${round(m.pOne * 100)}%. Model assumption: scheduled patches usually land on the target date during US working hours, sometimes a day or two late, so 85% with 2+ days of margin, 75% with 1–2 days, 60% on the deadline day itself, 8% if the deadline falls before 18:00 UTC on the target day or earlier.`);
      } else if (m.gapsDays.length >= 3) {
        const longer = m.gapsDays.filter((g) => g > m.elapsedDays);
        const hit = longer.filter((g) => g <= m.elapsedDays + m.windowDays).length;
        facts.push(`Gaps between the last ${m.gapsDays.length + 1} releases in this line: ${m.gapsDays.map((g) => round(g, 0)).join(", ")} days.`);
        working.push(
          `Elapsed since the last release: ${round(m.elapsedDays, 1)} days; time left to the deadline: ${round(m.windowDays, 1)} days.`,
          longer.length
            ? `Of the ${longer.length} past gaps longer than ${round(m.elapsedDays, 1)} days, ${hit} ended within ${round(m.elapsedDays + m.windowDays, 1)} days → P(next release in time) = (${hit} + 0.5) / (${longer.length} + 1) = ${round(m.pOne * 100)}%.`
            : `Already longer than every past gap → P(next release in time) set to ${round(m.pOne * 100)}%.`,
        );
      } else {
        working.push(`Fewer than 3 past gaps in this line, so P(next release in time) = 50%.`);
      }
      if (!p.orLater && m.stepsNeeded > 1) {
        working.push(`${fmtVersion(p.target)} is ${m.stepsNeeded} releases ahead of the latest, so every one must ship first: P = ${round(m.pOne * 100)}%^${m.stepsNeeded}${m.scheduled ? " (scheduled: × 0.3)" : ""}.`);
      }
    }
    working.push(`P(${target} released by ${p.deadline.toISOString()}) = ${round(m.pYes * 100)}%.`);

    const csv = [
      "version,release_date_utc",
      ...list
        .filter((r) => r.version[0] === p.target[0] && (p.target[2] === 0 || r.version[1] === p.target[1]))
        .sort((a, b) => a.date.getTime() - b.date.getTime())
        .map((r) => `${fmtVersion(r.version)},${day(r.date)}`),
    ].join("\n");

    const latestKey = m.latestInLine ? fmtVersion(m.latestInLine.version) : "none";
    return {
      pYes: m.pYes,
      facts,
      criterion: `Whether ${target} is released by the market's deadline.`,
      working,
      sources: [
        { url: project.recordUrl, label: `${project.label} release record`, retrievedAt },
        ...(sched ? [{ url: sched.url, label: "Kubernetes patch release schedule", retrievedAt }] : []),
      ],
      csv,
      csvName: `${project.key}-${lineLabel.replace(/\.x$/, "")}-releases.csv`,
      factKey: `release:${project.key}:${fmtVersion(p.target)}:${m.released ? "out" : `latest=${latestKey}`}${m.scheduled ? `:sched=${day(m.scheduled)}` : ""}`,
    };
  },
};
