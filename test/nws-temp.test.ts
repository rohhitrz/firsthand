import "./setup.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, test } from "node:test";
import {
  cliDayWindow,
  dayExtreme,
  durationHours,
  expandHourly,
  matchTemp,
  nwsTemp,
  tempModel,
  type GridValue,
} from "../src/handlers/nws-temp.ts";
import { findHandler } from "../src/handlers/index.ts";
import type { Market } from "../src/markets.ts";

const markets = JSON.parse(readFileSync(new URL("./fixtures/markets.sample.json", import.meta.url), "utf8")) as Market[];
const centralPark = markets[1];

test("matches the Central Park minimum-temperature market", () => {
  const p = matchTemp(centralPark.question);
  assert.ok(p);
  assert.equal(p.kind, "min");
  assert.equal(p.cmp, "gte");
  assert.equal(p.thresholdF, 46);
  assert.deepEqual(p.date, { y: 2026, m: 11, d: 4 });
  assert.equal(findHandler(centralPark)?.handler.name, "nws-temp");
});

test("does not match other questions", () => {
  assert.equal(matchTemp("Will Warsaw's temperature be above 0°C at 12:00 UTC on Dec 9, 2026?"), null);
  assert.equal(matchTemp("Will Central Park get 2 inches of snow on Dec 4, 2026?"), null);
  // The Yes label disagrees with the question: skip rather than guess.
  assert.equal(matchTemp({ ...centralPark, resolutionCriteria: '- "Yes, below 46°F": Wins if …' }), null);
  assert.equal(matchTemp("Will Central Park's minimum temperature on Dec 4, 2026 be below 30°F?")?.cmp, "lt");
});

test("durations and hourly expansion", () => {
  assert.equal(durationHours("PT1H"), 1);
  assert.equal(durationHours("PT3H"), 3);
  assert.equal(durationHours("P1DT2H"), 26);
  const h = expandHourly([
    { validTime: "2026-12-04T05:00:00+00:00/PT3H", value: 8 },
    { validTime: "2026-12-04T08:00:00+00:00/PT1H", value: null },
    { validTime: "2026-12-04T09:00:00+00:00/PT1H", value: 7 },
  ]);
  assert.deepEqual(
    h.map((p) => [p.t.toISOString(), p.value]),
    [
      ["2026-12-04T05:00:00.000Z", 8],
      ["2026-12-04T06:00:00.000Z", 8],
      ["2026-12-04T07:00:00.000Z", 8],
      ["2026-12-04T09:00:00.000Z", 7],
    ],
  );
});

test("the CLI day is midnight to midnight local standard time", () => {
  const w = cliDayWindow({ y: 2026, m: 11, d: 4 }, -5);
  assert.equal(w.start.toISOString(), "2026-12-04T05:00:00.000Z");
  assert.equal(w.end.toISOString(), "2026-12-05T05:00:00.000Z");
});

/** A synthetic grid: 9°C around midday, lowest (6°C) at 11:00Z each day. */
function grid(): GridValue[] {
  const out: GridValue[] = [];
  const t0 = Date.parse("2026-12-02T12:00:00Z");
  for (let h = 0; h < 5 * 24; h++) {
    const t = new Date(t0 + h * 3_600_000);
    const hourOfDay = t.getUTCHours();
    const value = 7.5 + 1.5 * Math.cos(((hourOfDay - 23) / 24) * 2 * Math.PI) + (t.getUTCDate() === 4 ? 0.5 : 0);
    out.push({ validTime: `${t.toISOString().replace(".000Z", "+00:00")}/PT1H`, value: Math.round(value * 10) / 10 });
  }
  return out;
}

test("day minimum over the CLI window", () => {
  const w = cliDayWindow({ y: 2026, m: 11, d: 4 }, -5);
  const ext = dayExtreme(expandHourly(grid()), w.start, w.end, "min");
  assert.ok(ext);
  assert.equal(ext.hours, 24); // [start, end): the next local midnight belongs to the next CLI day
  assert.ok(ext.rows.every((r) => r.t.getTime() < w.end.getTime()));
  assert.equal(ext.at.toISOString(), "2026-12-04T11:00:00.000Z");
  assert.ok(Math.abs(ext.valueF - (6.5 * 9) / 5 - 32) < 1e-9); // 6.5°C = 43.7°F
  assert.equal(dayExtreme(expandHourly(grid()), new Date("2026-12-09T05:00:00Z"), new Date("2026-12-10T05:00:00Z"), "min"), null);
});

test("temperature model probabilities", () => {
  const p = matchTemp(centralPark.question)!;
  const now = new Date("2026-12-02T15:00:00Z");
  const at = new Date("2026-12-04T11:00:00Z");
  const cold = tempModel(p, 43.7, at, now);
  assert.ok(cold.pYes < 0.25, `p=${cold.pYes}`);
  const warm = tempModel(p, 50, at, now);
  assert.ok(warm.pYes > 0.85, `p=${warm.pYes}`);
  // sd = 1.8 + 0.6 * lead(1.83 days)
  assert.ok(Math.abs(cold.sdF - (1.8 + 0.6 * (44 / 24))) < 1e-9);
});

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

test("handler end to end with stubbed NWS responses", async () => {
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/points/")) {
      return new Response(JSON.stringify({ properties: { forecastGridData: "https://api.weather.gov/gridpoints/OKX/33,37", gridId: "OKX", gridX: 33, gridY: 37 } }));
    }
    if (url.includes("/gridpoints/")) {
      return new Response(JSON.stringify({ properties: { updateTime: "2026-12-02T14:01:22+00:00", temperature: { uom: "wmoUnit:degC", values: grid() } } }));
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  const p = matchTemp(centralPark.question)!;
  const f = await nwsTemp.run(centralPark, p, new Date("2026-12-02T15:00:00Z"));
  assert.ok(f.pYes < 0.25);
  assert.equal(f.sources[0].url, "https://api.weather.gov/gridpoints/OKX/33,37");
  assert.equal(f.sources[0].publishedAt, "2026-12-02T14:01:22+00:00");
  assert.match(f.facts[0], /43\.7°F/);
  assert.match(f.facts[1], /45\.5°F/);
  assert.equal(f.csv.split("\n").length, 25);
  assert.equal(f.value, 43.7);
  assert.equal(f.minChange, 1);
  assert.ok(f.working.some((l) => /^Model assumption: forecast error/.test(l)));
  assert.equal(f.factKey, "nws-grid:OKX/33,37:2026-12-02T14:01:22+00:00:2026-12-04:min");
});
