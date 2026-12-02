import "./setup.ts";
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import {
  cadenceProbability,
  cmpVersion,
  lineGaps,
  matchRelease,
  parseGithubReleases,
  parseGoReleasePage,
  parseK8sSchedule,
  parseNodeIndex,
  scheduledProbability,
  releaseModel,
  releases,
  type Release,
} from "../src/handlers/releases.ts";
import type { Market } from "../src/markets.ts";

const now = new Date("2026-12-02T15:00:00Z");
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

test("matches release questions and reads 'or later'", () => {
  const go = matchRelease("Will Go 1.27.5 be released by Dec 8, 2026?");
  assert.deepEqual(go && { ...go, deadline: go.deadline.toISOString() }, { project: "go", target: [1, 27, 5], orLater: false, deadline: "2026-12-08T23:59:59.000Z" });
  const node = matchRelease("Will Node.js v26.14.0 or later be released by Dec 11, 2026?");
  assert.equal(node?.project, "node");
  assert.equal(node?.orLater, true);
  assert.equal(matchRelease("Will Kubernetes v1.37.4 be released by Dec 10, 2026?")?.project, "kubernetes");
  assert.equal(matchRelease("Will Bun bun-v1.4.6 or later be published on GitHub by Dec 11, 2026?")?.project, "bun");
  const listed = matchRelease("Will Go 1.27.5 be listed with a release date at go.dev/doc/devel/release by 2026-12-08 23:59 UTC?");
  assert.equal(listed?.project, "go");
  assert.equal(listed?.deadline.toISOString(), "2026-12-08T23:59:00.000Z");
  assert.equal(matchRelease("Will the Go team publish a blog post by Dec 8, 2026?"), null);
  assert.equal(matchRelease("Will Central Park's minimum temperature on Dec 4, 2026 be 46°F or higher?"), null);
});

test("record parsers", () => {
  const go = parseGoReleasePage(`<p>go1.27.4 (released 2026-11-04) includes security fixes</p><p>go1.27.0 (released 2026-08-11)</p><p>go1.20 (released 2023-02-01)</p>`);
  assert.deepEqual(go.map((r) => [r.version.join("."), r.date.toISOString().slice(0, 10)]), [["1.27.4", "2026-11-04"], ["1.27.0", "2026-08-11"], ["1.20.0", "2023-02-01"]]);
  assert.equal(parseNodeIndex([{ version: "v26.13.1", date: "2026-11-20" }])[0].version.join("."), "26.13.1");
  const gh = parseGithubReleases([
    { tag_name: "bun-v1.4.5", published_at: "2026-11-28T01:00:00Z" },
    { tag_name: "v1.38.0-rc.1", published_at: "2026-11-28T01:00:00Z", prerelease: true },
    { tag_name: "v1.38.0-beta.0", published_at: "2026-11-20T01:00:00Z" },
    { tag_name: "x", published_at: null },
  ]);
  assert.deepEqual(gh.map((r) => r.version.join(".")), ["1.4.5"]);
  const yaml = `schedules:\n- endOfLifeDate: "2027-10-28"\n  next:\n    cherryPickDeadline: "2026-12-05"\n    release: 1.37.4\n    targetDate: "2026-12-09"\n  release: "1.37"\n`;
  assert.equal(parseK8sSchedule(yaml, [1, 37, 4])?.toISOString().slice(0, 10), "2026-12-09");
  assert.equal(parseK8sSchedule(yaml, [1, 36, 9]), null);
  // Real layout: several lines, each with a "next" patch and a list of previous ones.
  const real = [
    "schedules:",
    "- endOfLifeDate: \"2027-10-28\"",
    "  next:",
    "    cherryPickDeadline: \"2026-12-04\"",
    "    release: 1.37.4",
    "    targetDate: \"2026-12-08\"",
    "  previousPatches:",
    "  - cherryPickDeadline: \"2026-11-20\"",
    "    release: 1.37.3",
    "    targetDate: \"2026-11-25\"",
    "  - cherryPickDeadline: \"2026-10-09\"",
    "    release: 1.37.2",
    "  release: \"1.37\"",
    "- endOfLifeDate: \"2027-06-28\"",
    "  next:",
    "    cherryPickDeadline: \"2026-12-18\"",
    "    release: 1.36.8 # next",
    "    targetDate: \"2026-12-22\"",
    "",
  ].join("\n");
  const day = (v: [number, number, number]) => parseK8sSchedule(real, v)?.toISOString().slice(0, 10) ?? null;
  assert.equal(day([1, 37, 4]), "2026-12-08");
  assert.equal(day([1, 37, 3]), "2026-11-25");
  assert.equal(day([1, 36, 8]), "2026-12-22");
  assert.equal(day([1, 37, 2]), null); // its own entry has no date: never borrow a neighbour's
  assert.equal(day([1, 37, 40]), null);
  assert.ok(cmpVersion([1, 27, 5], [1, 27, 4]) > 0);
});

const rel = (v: string, d: string): Release => ({ version: v.split(".").map(Number) as [number, number, number], date: new Date(`${d}T00:00:00Z`) });
// Roughly monthly patch releases.
const goHistory = [rel("1.27.0", "2026-08-11"), rel("1.27.1", "2026-09-02"), rel("1.27.2", "2026-10-07"), rel("1.27.3", "2026-10-30"), rel("1.27.4", "2026-11-04"), rel("1.26.9", "2026-11-04")];

test("line gaps and cadence probability", () => {
  const { gaps } = lineGaps(goHistory, 1, 27);
  assert.deepEqual(gaps.map((g) => Math.round(g)), [22, 35, 23, 5]);
  // 28 days elapsed, 6 days left: of gaps > 28 (just 35), it ends by 34 → (0 + 0.5) / 2 = 25%... 35 > 34 so a miss.
  assert.equal(cadenceProbability(gaps, 28, 6), 0.25);
  assert.equal(cadenceProbability(gaps, 28, 8), 0.75);
  assert.equal(cadenceProbability(gaps, 40, 3), 0.5);
});

test("a scheduled patch is less safe the closer its target is to the deadline", () => {
  const deadline = new Date("2026-12-10T23:59:00Z");
  assert.equal(scheduledProbability(new Date("2026-12-08T00:00:00Z"), deadline), 0.85);
  assert.equal(scheduledProbability(new Date("2026-12-09T00:00:00Z"), deadline), 0.75);
  assert.equal(scheduledProbability(new Date("2026-12-10T00:00:00Z"), deadline), 0.6);
  assert.equal(scheduledProbability(new Date("2026-12-11T00:00:00Z"), deadline), 0.08);
  // A deadline early on the target day itself: the patch usually lands later that day.
  assert.equal(scheduledProbability(new Date("2026-12-10T00:00:00Z"), new Date("2026-12-10T12:00:00Z")), 0.08);
});

test("release model: already out, scheduled, cadence and multi-step", () => {
  const p = matchRelease("Will Go 1.27.5 be released by Dec 8, 2026?")!;
  const out = releaseModel(p, [...goHistory, rel("1.27.5", "2026-12-02")], now, null);
  assert.ok(out.released && out.pYes > 0.95);
  const cad = releaseModel(p, goHistory, now, null);
  assert.equal(cad.stepsNeeded, 1);
  assert.ok(cad.pYes > 0.03 && cad.pYes < 0.97);
  const two = releaseModel({ ...p, target: [1, 27, 6] }, goHistory, now, null);
  assert.ok(two.pYes <= cad.pYes);
  const k = matchRelease("Will Kubernetes v1.37.4 be released by Dec 10, 2026?")!;
  assert.equal(releaseModel(k, [rel("1.37.3", "2026-11-12")], now, new Date("2026-12-08T00:00:00Z")).pYes, 0.85);
  assert.equal(releaseModel(k, [rel("1.37.3", "2026-11-12")], now, new Date("2026-12-16T00:00:00Z")).pYes, 0.08);
});

test("releases handler end to end (Node index)", async () => {
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url === "https://nodejs.org/dist/index.json") {
      return new Response(JSON.stringify([
        { version: "v26.13.0", date: "2026-11-25" },
        { version: "v26.12.0", date: "2026-11-04" },
        { version: "v26.11.0", date: "2026-10-21" },
        { version: "v26.10.0", date: "2026-10-07" },
        { version: "v24.12.0", date: "2026-11-11" },
      ]));
    }
    return new Response("", { status: 404 });
  }) as typeof fetch;
  const p = matchRelease("Will Node.js v26.14.0 or later be released by Dec 11, 2026?")!;
  const f = await releases.run({} as Market, p, now);
  // A minor target uses the whole 26.x line: gaps 14, 14, 21 days; last 7.6 days ago; 9 days left
  // → of 3 gaps longer than 7.6, 2 end by 16.6 → (2 + 0.5) / 4 = 62.5%.
  assert.match(f.facts[0], /latest Node\.js 26\.x release .* is 26\.13\.0/);
  assert.match(f.facts[1], /14, 14, 21 days/);
  assert.equal(f.pYes, 0.625);
  assert.equal(f.csvName, "node-26-releases.csv");
  assert.match(f.factKey, /^release:node:26\.14\.0:/);
});
