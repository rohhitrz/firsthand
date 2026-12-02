import "./setup.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, test } from "node:test";
import { dampedChange, valueAt } from "../src/calc.ts";
import { findHandler } from "../src/handlers/index.ts";
import { matchNwps, nwps, nwpsMode, nwpsModel, seriesPoints } from "../src/handlers/nwps.ts";
import { hourlyTail, matchPegel, pegelModel, pegelonline, toPoints } from "../src/handlers/pegelonline.ts";
import type { Market } from "../src/markets.ts";

const markets = JSON.parse(readFileSync(new URL("./fixtures/markets.sample.json", import.meta.url), "utf8")) as Market[];
const kaub = markets[0];
const now = new Date("2026-12-02T15:00:00Z");

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

// ---------- shared math ----------

test("valueAt interpolates and refuses to extrapolate", () => {
  const s = [
    { t: new Date("2026-12-07T00:00:00Z"), v: 80 },
    { t: new Date("2026-12-07T12:00:00Z"), v: 90 },
  ];
  assert.equal(valueAt(s, new Date("2026-12-07T06:00:00Z")), 85);
  assert.equal(valueAt(s, new Date("2026-12-07T12:00:00Z")), 90);
  assert.equal(valueAt(s, new Date("2026-12-08T00:00:00Z")), null);
});

test("dampedChange approaches slope × τ", () => {
  assert.ok(Math.abs(dampedChange(-1, 0, 36)) < 1e-12);
  assert.ok(Math.abs(dampedChange(-1, 1000, 36) + 36) < 1e-9);
  assert.ok(dampedChange(-1, 36, 36) > -36 && dampedChange(-1, 36, 36) < -22);
});

// ---------- PEGELONLINE ----------

/** 15-minute readings falling 2 cm/day from 100 cm over 5 days, ending 2026-12-02T14:00Z. */
function kaubReadings(slopePerDay = -2) {
  const end = Date.parse("2026-12-02T14:00:00Z");
  const out = [];
  for (let i = 5 * 96; i >= 0; i--) {
    const t = end - i * 15 * 60_000;
    const v = Math.round(100 + (slopePerDay * (t - end)) / 86_400_000);
    out.push({ timestamp: new Date(t).toISOString().replace("Z", "+00:00"), value: v });
  }
  return out;
}

test("matches the Kaub market from its data source", () => {
  const p = matchPegel(kaub);
  assert.ok(p);
  assert.equal(p.uuid, "1d26e504-7f9e-480a-b52c-5932be6549ab");
  assert.equal(p.cmp, "lt");
  assert.equal(p.thresholdCm, 85);
  assert.equal(p.target.toISOString(), "2026-12-07T12:00:00.000Z");
  assert.equal(findHandler(kaub)?.handler.name, "pegelonline");
});

test("trend model: a slow fall from 100 cm stays well above 85 cm", () => {
  const p = matchPegel(kaub)!;
  const pts = toPoints(kaubReadings());
  assert.equal(hourlyTail(pts, 72).length, 73);
  const m = pegelModel(p, pts, null, now);
  assert.equal(m.method, "trend");
  assert.ok(Math.abs((m.slopePerDay ?? 0) + 2) < 0.2, `slope ${m.slopePerDay}`);
  assert.ok(m.meanCm > 96 && m.meanCm < 98, `mean ${m.meanCm}`);
  assert.ok(m.pYes < 0.3, `p ${m.pYes}`);
});

test("forecast model uses the official series at the target time", () => {
  const p = matchPegel(kaub)!;
  const fc = [
    { t: new Date("2026-12-06T00:00:00Z"), v: 82 },
    { t: new Date("2026-12-08T00:00:00Z"), v: 78 },
  ];
  const m = pegelModel(p, toPoints(kaubReadings()), fc, now);
  assert.equal(m.method, "forecast");
  assert.equal(m.meanCm, 79);
  assert.ok(m.pYes > 0.6, `p ${m.pYes}`);
  assert.ok(m.sdCm < 14, `sd ${m.sdCm}`);
});

test("pegelonline handler end to end (no forecast series)", async () => {
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/W/measurements.json")) return new Response(JSON.stringify(kaubReadings()));
    if (url.includes("includeTimeseries")) return new Response(JSON.stringify({ shortname: "KAUB", timeseries: [{ shortname: "W" }, { shortname: "Q" }] }));
    return new Response("[]", { status: 404 });
  }) as typeof fetch;
  const f = await pegelonline.run(kaub, matchPegel(kaub)!, now);
  assert.match(f.facts[0], /latest reading 100 cm at 2026-12-02T14:00:00.000Z/);
  assert.match(f.facts[1], /-2 cm per day/);
  assert.equal(f.factKey, "pegel:1d26e504-7f9e-480a-b52c-5932be6549ab:trend:2026-12-02T14");
  assert.ok(f.csv.startsWith("series,time_utc,value_cm\nobserved,"));
  assert.match(f.sources[0].url, /W\/measurements\.json\?start=P3D$/);
  // 5 days out with only a trend: held, not sent.
  assert.match(f.hold ?? "", /too weak past 2 days/);
});

test("pegelonline uses only the exact WV forecast series, and survives a broken station lookup", async () => {
  const seen: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    seen.push(url);
    if (url.includes("/W/measurements.json")) return new Response(JSON.stringify(kaubReadings()));
    if (url.includes("includeTimeseries")) return new Response(JSON.stringify({ timeseries: [{ shortname: "W" }, { shortname: "WV_UG" }, { shortname: "WVE" }] }));
    return new Response("[]", { status: 404 });
  }) as typeof fetch;
  const f = await pegelonline.run(kaub, matchPegel(kaub)!, now);
  assert.match(f.factKey, /:trend:/);
  assert.ok(!seen.some((u) => /WV_UG|WVE/.test(u)), "estimate/ensemble series must not be read");

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/W/measurements.json")) return new Response(JSON.stringify(kaubReadings()));
    return new Response("<html>not json</html>"); // 200 with a body that is not JSON
  }) as typeof fetch;
  const g = await pegelonline.run(kaub, matchPegel(kaub)!, now);
  assert.match(g.factKey, /:trend:/);
});

test("pegelonline needs PEGELONLINE in the sources before it trusts a gauge name", () => {
  assert.equal(matchPegel({ ...kaub, dataSources: ["https://example.com/rhine"] }), null);
  const flipped = { ...kaub, resolutionCriteria: '- "Yes, 85 cm or above": Wins if the reading is 85 cm or greater.' };
  assert.equal(matchPegel(flipped), null);
});

// ---------- NWPS ----------

const cairo: Pick<Market, "question" | "dataSources"> & { resolutionCriteria?: string } = {
  question: "Will the Ohio River at Cairo, IL (CIRI2) reach a stage of 17.5 ft or higher on Dec 8, 2026?",
  dataSources: ["https://water.noaa.gov/gauges/ciri2"],
};

test("matches an NWPS gauge from the question and source", () => {
  const p = matchNwps(cairo);
  assert.ok(p);
  assert.equal(p.lid, "CIRI2");
  assert.equal(p.cmp, "gte");
  assert.equal(p.thresholdFt, 17.5);
  // "reach … on Dec 8" is the day's highest stage, over Cairo's local standard day (UTC-6).
  assert.equal(p.mode, "max");
  assert.equal(p.target.toISOString(), "2026-12-08T06:00:00.000Z");
  const crest = matchNwps({ ...cairo, question: "Will the Ohio River at Cairo crest at 17.5 ft or higher on Dec 8, 2026?" });
  assert.equal(crest?.mode, "max");
  const utcDay = matchNwps({ ...cairo, question: "Will the Ohio River at Cairo reach 17.5 ft or higher on Dec 8, 2026 (UTC)?" });
  assert.equal(utcDay?.target.toISOString(), "2026-12-08T00:00:00.000Z");
  const at = matchNwps({ ...cairo, question: "Will the Ohio River at Cairo be at 17.5 ft or higher at 12:00 UTC on Dec 8, 2026?" });
  assert.equal(at?.mode, "at");
  assert.equal(at?.target.toISOString(), "2026-12-08T12:00:00.000Z");
  assert.equal(matchNwps(kaub), null);
});

test("NWPS reads the mode from the resolution criteria and skips when unclear", () => {
  const q = "Will the Ohio River at Cairo be 17.5 ft or higher on Dec 8, 2026?";
  assert.equal(nwpsMode({ ...cairo, question: q }), null);
  assert.equal(matchNwps({ ...cairo, question: q }), null);
  const fromCriteria = { ...cairo, question: q, resolutionCriteria: '- "Yes, 17.5 ft or higher": Wins if the stage at Cairo reaches 17.5 ft at any time on December 8.' };
  assert.equal(matchNwps(fromCriteria)?.mode, "max");
  const atCriteria = { ...cairo, question: q, resolutionCriteria: '- "Yes, 17.5 ft or higher": Wins if the observed stage at 18:00 UTC on December 8 is 17.5 ft or more.' };
  assert.deepEqual(nwpsMode(atCriteria), { mode: "at", minutes: 18 * 60 });
});

test("NWPS needs the gauge in the sources, and the label to agree", () => {
  assert.equal(matchNwps({ ...cairo, dataSources: ["https://example.com/river-news"] }), null);
  const flipped = { ...cairo, resolutionCriteria: '- "Yes, below 17.5 ft": Wins if the highest stage is below 17.5 ft.' };
  assert.equal(matchNwps(flipped), null);
});

function cairoForecast() {
  const out = [];
  for (let h = 0; h <= 6 * 24; h += 6) {
    const t = new Date(Date.parse("2026-12-02T18:00:00Z") + h * 3_600_000);
    out.push({ validTime: t.toISOString(), generatedTime: "2026-12-02T14:00:00Z", primary: Math.round((15 + h / 48) * 100) / 100, secondary: 0 });
  }
  return out;
}

test("NWPS model reads the forecast and widens past its end", () => {
  const p = { ...matchNwps(cairo)!, mode: "at" as const, target: new Date("2026-12-08T12:00:00Z") };
  const fc = seriesPoints(cairoForecast());
  const m = nwpsModel(p, fc, now);
  assert.equal(m.beyondForecast, false);
  assert.ok(Math.abs(m.meanFt - (15 + 138 / 48)) < 0.02, `mean ${m.meanFt}`);
  const late = nwpsModel({ ...p, target: new Date("2026-12-10T12:00:00Z") }, fc, now);
  assert.equal(late.beyondForecast, true);
  assert.ok(late.sdFt > m.sdFt);
  assert.equal(late.hold, undefined); // 1.75 days past the end
  const tooLate = nwpsModel({ ...p, target: new Date("2026-12-12T12:00:00Z") }, fc, now);
  assert.match(tooLate.hold ?? "", /past the end of the official forecast/);
  assert.deepEqual(seriesPoints([{ validTime: "2026-12-02T00:00:00Z", primary: -999 }]), []);
});

test("nwps handler end to end", async () => {
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/gauges/CIRI2/stageflow")) {
      return new Response(
        JSON.stringify({
          observed: { issuedTime: "2026-12-02T14:30:00Z", primaryUnits: "ft", data: [{ validTime: "2026-12-02T14:00:00Z", primary: 15.1 }] },
          forecast: { issuedTime: "2026-12-02T14:00:00Z", primaryUnits: "ft", data: cairoForecast() },
        }),
      );
    }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  const f = await nwps.run(cairo as Market, matchNwps(cairo)!, now);
  assert.match(f.facts[0], /issued 2026-12-02T14:00:00Z/);
  assert.match(f.facts[1], /Latest observed stage: 15.1 ft/);
  assert.equal(f.factKey, "nwps:CIRI2:2026-12-02T14:00:00Z:max:2026-12-08");
  assert.match(f.facts[0], /highest stage on 2026-12-08, counted UTC-6 \(local standard time\)/);
  assert.equal(f.value, 18); // the highest forecast point inside 06:00Z Dec 8 to 06:00Z Dec 9
  assert.equal(f.minChange, 0.5);
  assert.ok(f.pYes > 0.5 && f.pYes < 0.7, `p ${f.pYes}`);
});
