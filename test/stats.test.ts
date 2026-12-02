import "./setup.ts";
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { findHandler } from "../src/handlers/index.ts";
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
  await assert.rejects(statcanLfs.run(lfs, matchLfs(lfs)!, new Date()), /not Canada's unemployment rate/);
});
