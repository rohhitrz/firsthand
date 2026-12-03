import "./setup.ts";
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { findHandler } from "../src/handlers/index.ts";
import { round } from "../src/calc.ts";
import { lfsModel, matchLfs, parseWds, statcanLfs, VECTOR, type MonthValue } from "../src/handlers/statcan-lfs.ts";
import type { Market } from "../src/markets.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

export function market(question: string, extra: Partial<Market> = {}): Market {
  return {
    address: "0x" + "2".repeat(40),
    question,
    category: "official_statistics",
    status: "open",
    odds: { yes: 0.26, no: 0.74 },
    closesAt: "2026-12-04T14:00:00Z",
    evidenceCutoffAt: "2026-12-03T12:30:00Z",
    evidenceOpen: true,
    resolutionCriteria: "",
    dataSources: [],
    settled: null,
    ...extra,
  };
}

// ---------- Statistics Canada LFS ----------

const lfs = market("Will Statistics Canada report a November 2026 unemployment rate of ≥6.8% in its Labour Force Survey on Dec 4, 2026?");

test("matches the StatCan unemployment market", () => {
  assert.deepEqual(matchLfs(lfs), { cmp: "gte", threshold: 6.8, month: "2026-11" });
  assert.equal(findHandler(lfs)?.handler.name, "statcan-lfs");
  assert.equal(matchLfs(market("Will the BLS report an unemployment rate of 4.5% or higher for November 2026?")), null);
});

/** 60 months alternating 6.5/6.6/6.7, ending 6.7 in Oct 2026. Changes are 0 or ±0.1. */
function series(): MonthValue[] {
  const out: MonthValue[] = [];
  const cycle = [6.5, 6.6, 6.7, 6.7, 6.6];
  for (let i = 0; i < 60; i++) {
    const d = new Date(Date.UTC(2021, 10 + i, 1));
    out.push({ month: d.toISOString().slice(0, 7), value: cycle[i % 5] });
  }
  out[out.length - 1] = { month: "2026-10", value: 6.7 };
  return out;
}

test("LFS model counts past changes that would cross the line", () => {
  const s = series();
  assert.equal(s.at(-1)!.month, "2026-10");
  const m = lfsModel(matchLfs(lfs)!, s);
  // From 6.7 the rate needs +0.1 or more; in the cycle that happens on 2 moves in 5.
  assert.ok(m.hits > 0 && m.hits < m.changes.length);
  assert.ok(m.pYes > 0.35 && m.pYes < 0.45, `p ${m.pYes}`);
  const out = lfsModel(matchLfs(lfs)!, [...s, { month: "2026-11", value: 6.9 }]);
  assert.equal(out.published?.value, 6.9);
  assert.equal(out.pYes, 0.97);
  assert.throws(() => lfsModel(matchLfs(lfs)!, s.slice(0, -2)), /only looks one month ahead/);
});

test("parses WDS and runs end to end", async () => {
  const points = series().map((x) => ({ refPer: `${x.month}-01`, value: x.value, decimals: 1 }));
  const wds = [{ status: "SUCCESS", object: { vectorId: VECTOR, vectorDataPoint: points } }];
  assert.equal(parseWds(wds).length, 60);
  assert.throws(() => parseWds([{ status: "FAILED" }]), /FAILED/);
  const calls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push(`${init?.method} ${url}`);
    if (url.endsWith("getDataFromVectorsAndLatestNPeriods")) return Response.json(wds);
    if (url.endsWith("getSeriesInfoFromVector")) return Response.json([{ status: "SUCCESS", object: { SeriesTitleEn: "Canada;Unemployment rate;Both sexes;15 years and over;Estimate" } }]);
    return new Response("", { status: 404 });
  }) as typeof fetch;
  const f = await statcanLfs.run(lfs, matchLfs(lfs)!, new Date("2026-12-02T18:00:00Z"));
  assert.match(f.facts[0], /6\.7% for 2026-10/);
  assert.ok(f.working.some((l) => l.startsWith("Model assumption")));
  assert.equal(f.factKey, "lfs:2026-11:latest=2026-10");
  assert.ok(calls.every((c) => c.startsWith("POST ")));

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("getDataFromVectorsAndLatestNPeriods")) return Response.json(wds);
    return Response.json([{ status: "SUCCESS", object: { SeriesTitleEn: "Canada;Employment rate" } }]);
  }) as typeof fetch;
  await assert.rejects(statcanLfs.run(lfs, matchLfs(lfs)!, new Date()), /not Canada's headline unemployment rate/);
});

// ---------- F1 standings ----------

import { convolve, eventDist, f1Standings, matchF1, pAhead } from "../src/handlers/f1.ts";

const f1q = market("Will Lando Norris finish ahead of George Russell in the 2026 F1 drivers' standings on formula1.com after the Dec 6 Abu Dhabi GP?", {
  evidenceCutoffAt: "2026-12-05T13:00:00Z",
  odds: { yes: 0.53, no: 0.47 },
});
const f1c = market("Will McLaren finish ahead of Red Bull in the final 2026 F1 constructors' standings on formula1.com after the Dec 6 Abu Dhabi GP?");

test("matches F1 head-to-head standings markets", () => {
  assert.deepEqual(matchF1(f1q), { kind: "drivers", season: 2026, a: "Lando Norris", b: "George Russell" });
  assert.deepEqual(matchF1(f1c), { kind: "constructors", season: 2026, a: "McLaren", b: "Red Bull" });
  assert.equal(findHandler(f1c)?.handler.name, "f1-standings");
  assert.equal(matchF1({ ...f1q, resolutionCriteria: `"Yes, Russell ahead of Norris"` }), null);
});

test("pAhead counts the gap, wins and full ties", () => {
  const a = new Map([[1, { pts: 25, win: true }], [2, { pts: 0, win: false }]]);
  const b = new Map([[1, { pts: 18, win: false }], [2, { pts: 18, win: false }]]);
  const d = eventDist(a, b, [1, 2], true); // +7 (win) or -18, half each
  assert.equal(pAhead(0, 0, d), 0.5);
  assert.equal(pAhead(18, 0, d), 0.75); // level after -18 with equal wins: a coin flip
  assert.equal(pAhead(18, 1, d), 1);
  const two = convolve(d, d);
  assert.equal([...two.values()].reduce((s, x) => s + x, 0), 1);
  assert.equal(pAhead(0, 0, two), 0.25); // only +14 twice
});

function ergRaces(rounds: { r: number; a: number; b: number; aPos: string; bPos: string }[], side: "a" | "b", key: "Results" | "SprintResults") {
  return {
    MRData: {
      RaceTable: {
        Races: rounds.map((x) => ({ round: String(x.r), raceName: `GP ${x.r}`, date: "2026-06-01", [key]: [{ position: side === "a" ? x.aPos : x.bPos, points: String(side === "a" ? x.a : x.b) }] })),
      },
    },
  };
}

test("F1 handler end to end with one Grand Prix left", async () => {
  const rounds = Array.from({ length: 23 }, (_, i) => ({ r: i + 1, a: i % 2 ? 18 : 25, b: i % 2 ? 25 : 15, aPos: i % 2 ? "2" : "1", bPos: i % 2 ? "1" : "3" }));
  const aPts = rounds.reduce((s, x) => s + x.a, 0);
  const bPts = rounds.reduce((s, x) => s + x.b, 0);
  const schedule = Array.from({ length: 24 }, (_, i) => ({ round: String(i + 1), raceName: i === 23 ? "Abu Dhabi Grand Prix" : `GP ${i + 1}`, date: i === 23 ? "2026-12-06" : "2026-06-01", time: "13:00:00Z" }));
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/driverstandings/"))
      return Response.json({
        MRData: {
          StandingsTable: {
            StandingsLists: [
              {
                season: "2026",
                round: "23",
                DriverStandings: [
                  { points: String(aPts), wins: "12", Driver: { driverId: "norris", givenName: "Lando", familyName: "Norris" } },
                  { points: String(bPts), wins: "11", Driver: { driverId: "russell", givenName: "George", familyName: "Russell" } },
                  { points: "100", wins: "0", Driver: { driverId: "george_x", givenName: "George", familyName: "Other" } },
                ],
              },
            ],
          },
        },
      });
    if (url.includes("/races/")) return Response.json({ MRData: { RaceTable: { Races: schedule } } });
    if (url.includes("/sprint/")) return Response.json({ MRData: { RaceTable: { Races: [] } } });
    if (url.includes("/drivers/norris/results/")) return Response.json(ergRaces(rounds, "a", "Results"));
    if (url.includes("/drivers/russell/results/")) return Response.json(ergRaces(rounds, "b", "Results"));
    return new Response("", { status: 404 });
  }) as typeof fetch;
  const f = await f1Standings.run(f1q, matchF1(f1q)!, new Date("2026-12-02T18:00:00Z"));
  // Gap +43 going into one race, more than the 26 points left: settled, so no shrink toward 50%.
  assert.equal(f.value, aPts - bPts);
  assert.equal(f.pYes, 0.97);
  assert.ok(f.working.some((l) => /so the order is settled/.test(l)));
  assert.match(f.facts[1], /Abu Dhabi Grand Prix \(round 24/);
  assert.equal(f.factKey, "f1:drivers:2026:norris-russell:after=23");
  assert.ok(f.working.some((l) => l.startsWith("Model assumption")));

  await assert.rejects(f1Standings.run(f1q, matchF1(f1q)!, new Date("2026-12-06T14:00:00Z")), /has started/);
});

// ---------- IBGE IPCA ----------

import { fitIpca, ibgeIpca, matchIpca, parseSidra } from "../src/handlers/ibge-ipca.ts";

const ipcaQ = market("Will IBGE report Brazil's Nov 2026 IPCA monthly change at ≥0.35% (2 decimals) in its Dec 11, 2026 release?", {
  evidenceCutoffAt: "2026-12-10T12:00:00Z",
});

test("matches the IPCA market and not IPCA-15", () => {
  assert.deepEqual(matchIpca(ipcaQ), { cmp: "gte", threshold: 0.35, month: "2026-11" });
  assert.equal(findHandler(ipcaQ)?.handler.name, "ibge-ipca");
  assert.equal(matchIpca(market("Will IBGE report Brazil's Nov 2026 IPCA-15 monthly change at ≥0.30%?")), null);
});

/** SIDRA-shaped rows: header first, month in D3. */
function sidra(rows: { month: string; v: number | string }[]) {
  return [
    { NC: "Nível Territorial (Código)", V: "Valor", D1C: "Brasil (Código)", D2C: "Variável (Código)", D3C: "Mês (Código)", D3N: "Mês", D4C: "Geral, grupo (Código)" },
    ...rows.map((r) => ({ NC: "1", V: String(r.v), D1C: "1", D2C: "63", D3C: r.month.replace("-", ""), D3N: r.month, D4C: "7169" })),
  ];
}

function months(n: number, end = "2026-10"): string[] {
  const [y, m] = end.split("-").map(Number);
  return Array.from({ length: n }, (_, i) => new Date(Date.UTC(y, m - 1 - (n - 1 - i), 1)).toISOString().slice(0, 7));
}

test("SIDRA parse, fit and end to end", async () => {
  assert.deepEqual(parseSidra(sidra([{ month: "2026-02", v: "0.5" }, { month: "2026-01", v: "..." }, { month: "2025-12", v: 0.2 }])), [
    { month: "2025-12", value: 0.2 },
    { month: "2026-02", value: 0.5 },
  ]);
  // IPCA-15 is the mean of this and last month's IPCA plus a little noise.
  const ms = months(72);
  const ipca = ms.map((m, i) => ({ month: m, v: round(0.3 + 0.2 * Math.sin(i / 3), 2) }));
  const ipca15 = ms.map((m, i) => ({ month: m, v: round((ipca[i].v + (ipca[i - 1]?.v ?? 0.3)) / 2 + (i % 3 - 1) * 0.02, 2) }));
  ipca15.push({ month: "2026-11", v: 0.4 });
  const rows = ms.slice(1).map((m, i) => ({ y: ipca[i + 1].v, x15: ipca15[i + 1].v, xPrev: ipca[i].v }));
  const fit = fitIpca(rows);
  assert.ok(fit.b15 > 1 && fit.bPrev < 0, JSON.stringify(fit));

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/t/7060/")) return Response.json(sidra(ipca));
    if (url.includes("/t/7062/")) return Response.json(sidra(ipca15));
    return new Response("", { status: 404 });
  }) as typeof fetch;
  const f = await ibgeIpca.run(ipcaQ, matchIpca(ipcaQ)!, new Date("2026-12-02T18:00:00Z"));
  assert.match(f.facts[0], /IPCA-15 for 2026-11 at 0\.40%/);
  assert.ok(f.pYes > 0 && f.pYes < 1);
  assert.ok(f.working.some((l) => l.startsWith("Model assumption")));

  globalThis.fetch = (async (input: string | URL | Request) =>
    Response.json(sidra(String(input).includes("/t/7060/") ? ipca : ipca15.slice(0, -1)))) as typeof fetch;
  await assert.rejects(ibgeIpca.run(ipcaQ, matchIpca(ipcaQ)!, new Date()), /not out yet/);
});

// ---------- new-market tracking ----------

import { noteSeenMarkets } from "../src/state.ts";

test("noteSeenMarkets flags only markets not seen before", () => {
  const a = "0x" + "a".repeat(40), b = "0x" + "b".repeat(40);
  noteSeenMarkets([]); // whatever an earlier test left, start from a known file
  const first = noteSeenMarkets([a]);
  assert.ok(first && first.has(a));
  assert.equal(noteSeenMarkets([a])?.size, 0);
  assert.deepEqual([...(noteSeenMarkets([a.toUpperCase().replace("0X", "0x"), b]) ?? [])], [b]);
});

test("noteSeenMarkets with save false reads without recording", () => {
  const c = "0x" + "c".repeat(40);
  noteSeenMarkets([]);
  assert.equal(noteSeenMarkets([c], { save: false })?.has(c), true);
  assert.equal(noteSeenMarkets([c], { save: false })?.has(c), true); // still new for the watch
  noteSeenMarkets([c]);
  assert.equal(noteSeenMarkets([c], { save: false })?.size, 0);
});

import { thresholdPercent } from "../src/markets.ts";

test("thresholdPercent takes the compared percentage, not another one in the question", () => {
  assert.equal(thresholdPercent({ question: "Will the rate be 6.5% or higher in Nov 2026?" }), 6.5);
  assert.equal(thresholdPercent({ question: "From 6.9% in October, will the rate be above 7.0% in Nov 2026?" }), 7);
  assert.equal(thresholdPercent({ question: "Will it move from 6.9% to 7.0% in Nov 2026?" }), null);
  assert.equal(matchIpca(market("Will IBGE report Brazil's IPCA monthly change for the decision 2026 at ≥0.35%?")), null);
});
