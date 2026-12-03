import "./setup.ts";
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { findHandler } from "../src/handlers/index.ts";
import { matchMetar, metarModel, modelValuesAt, openMeteo } from "../src/handlers/openmeteo.ts";
import { KP_SERIES_URL, kpModel, matchKp, OUTLOOK_URL, parseDayRange, parseKpSeries, parseOutlook, swpcKp } from "../src/handlers/swpc-kp.ts";
import { matchWikipedia, wikiModel, wikipedia } from "../src/handlers/wikipedia.ts";
import type { Market } from "../src/markets.ts";
import { readObservations, recordObservation } from "../src/state.ts";
import { NotYet } from "../src/handlers/types.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function market(question: string, extra: Partial<Market> = {}): Market {
  return {
    address: "0x" + "1".repeat(40),
    question,
    category: "test",
    status: "open",
    odds: { yes: 0.5, no: 0.5 },
    closesAt: "2026-12-11T00:00:00Z",
    evidenceCutoffAt: "2026-12-08T00:00:00Z",
    evidenceOpen: true,
    resolutionCriteria: "",
    dataSources: [],
    settled: null,
    ...extra,
  };
}

// ---------- Warsaw METAR (Open-Meteo) ----------

const warsaw = market("Will the METAR temperature at Warsaw Chopin (EPWA) be above 0°C at 12:00 UTC on Dec 9, 2026?", {
  resolutionCriteria: '- "Yes, above 0°C": Wins if the EPWA METAR at 12:00 UTC on 2026-12-09 reports a temperature above 0°C.',
});

test("matches the Warsaw METAR market and needs METAR or the ICAO code", () => {
  const p = matchMetar(warsaw);
  assert.ok(p);
  assert.equal(p.airport.icao, "EPWA");
  assert.equal(p.cmp, "gt");
  assert.equal(p.thresholdC, 0);
  assert.equal(p.target.toISOString(), "2026-12-09T12:00:00.000Z");
  assert.equal(findHandler(warsaw)?.handler.name, "openmeteo");
  assert.equal(matchMetar("Will Warsaw's temperature be above 0°C at 12:00 UTC on Dec 9, 2026?"), null);
});

function openMeteoBody() {
  const time: string[] = [];
  const e: number[] = [];
  const i: number[] = [];
  const g: number[] = [];
  for (let h = 0; h < 24; h++) {
    time.push(`2026-12-09T${String(h).padStart(2, "0")}:00`);
    e.push(1.6 + h * 0.01);
    i.push(2.2);
    g.push(1.0);
  }
  return { hourly: { time, temperature_2m_ecmwf_ifs025: e, temperature_2m_icon_eu: i, temperature_2m_gfs_seamless: g } };
}

test("METAR model combines models and rounds to whole °C", () => {
  const p = matchMetar(warsaw)!;
  const v = modelValuesAt(openMeteoBody(), p.target);
  assert.equal(Object.keys(v).length, 3);
  const m = metarModel(p, v, new Date("2026-12-02T15:00:00Z"));
  assert.ok(Math.abs(m.meanC - (1.72 + 2.2 + 1.0) / 3) < 1e-9);
  // "above 0°C" in whole degrees means a true value of at least 0.5°C.
  assert.ok(m.pYes > 0.55 && m.pYes < 0.8, `p ${m.pYes}`);
  assert.throws(() => metarModel(p, { icon_eu: 2 }, new Date()), /Fewer than two/);
});

test("openmeteo handler end to end", async () => {
  globalThis.fetch = (async () => new Response(JSON.stringify(openMeteoBody()))) as unknown as typeof fetch;
  const f = await openMeteo.run(warsaw, matchMetar(warsaw)!, new Date("2026-12-02T15:00:00Z"));
  assert.match(f.facts[0], /Three weather models for Warsaw Chopin \(EPWA\)/);
  assert.ok(f.working.some((l) => l.startsWith("Model assumption")));
  assert.equal(f.minChange, 1);
  assert.equal(f.csv.split("\n")[0], "time_utc,ecmwf_ifs025,icon_eu,gfs_seamless");
});

test("openmeteo waits when the forecast ends before the target, and fails on a gap inside it", async () => {
  const short = openMeteoBody();
  short.hourly.time = short.hourly.time.slice(0, 6); // ends 05:00, target is 12:00
  globalThis.fetch = (async () => new Response(JSON.stringify(short))) as unknown as typeof fetch;
  await assert.rejects(openMeteo.run(warsaw, matchMetar(warsaw)!, new Date("2026-12-02T15:00:00Z")), (e: Error) => e instanceof NotYet);
  const nulls = openMeteoBody() as { hourly: Record<string, unknown[]> };
  for (const k of Object.keys(nulls.hourly)) if (k !== "time") nulls.hourly[k] = nulls.hourly[k].map(() => null);
  globalThis.fetch = (async () => new Response(JSON.stringify(nulls))) as unknown as typeof fetch;
  await assert.rejects(openMeteo.run(warsaw, matchMetar(warsaw)!, new Date("2026-12-02T15:00:00Z")), (e: Error) => !(e instanceof NotYet) && /Fewer than two/.test(e.message));
});

// ---------- NOAA Kp ----------

const kpMarket = market("Will NOAA's planetary K-index reach Kp 5 or higher between Dec 5 and Dec 10, 2026?", {
  resolutionCriteria: '- "Yes, Kp 5 or higher": Wins if any 3-hour Kp value from Dec 5 to Dec 10 is 5 or higher.',
});

test("parses Kp windows and matches the market", () => {
  const r = parseDayRange("between Dec 5 and Dec 10, 2026")!;
  assert.equal(r.start.toISOString(), "2026-12-05T00:00:00.000Z");
  assert.equal(r.end.toISOString(), "2026-12-11T00:00:00.000Z");
  assert.equal(parseDayRange("Dec 5–10, 2026")!.end.toISOString(), "2026-12-11T00:00:00.000Z");
  assert.equal(parseDayRange("Dec 30 to Jan 2, 2026")!.end.toISOString(), "2027-01-03T00:00:00.000Z");
  const p = matchKp(kpMarket);
  assert.ok(p);
  assert.equal(p.threshold, 5);
  assert.equal(p.cmp, "gte");
  assert.equal(findHandler(kpMarket)?.handler.name, "swpc-kp");
});

test("reads the Kp series in both published shapes", () => {
  const arrays = [
    ["time_tag", "kp", "observed", "noaa_scale"],
    ["2026-12-02 00:00:00", "2.33", "observed", null],
    ["2026-12-05 03:00:00", "3.67", "predicted", null],
  ];
  const objects = [
    { time_tag: "2026-12-02T00:00:00", kp: 2.33, observed: "observed", noaa_scale: null },
    { time_tag: "2026-12-05T03:00:00", kp: 3.67, observed: "predicted", noaa_scale: null },
  ];
  assert.deepEqual(parseKpSeries(arrays), parseKpSeries(objects));
  assert.equal(parseKpSeries(arrays)[1].t.toISOString(), "2026-12-05T03:00:00.000Z");
});

const outlookText = `:Product: 27-day Space Weather Outlook Table 27DO.txt
:Issued: 2026 Dec 01 0300 UTC
#   UTC      Radio Flux   Planetary   Largest
#  Date       10.7 cm      A Index    Kp Index
2026 Dec 05     140          8          3
2026 Dec 06     138          5          2
2026 Dec 07     135          5          2
2026 Dec 08     135         12          4
2026 Dec 09     132          8          3
2026 Dec 10     130          5          2
`;

test("Kp model: outlook days, forecast days, and a storm already seen", () => {
  const p = matchKp(kpMarket)!;
  const outlook = parseOutlook(outlookText);
  assert.equal(outlook.issued, "2026 Dec 01 0300 UTC");
  assert.equal(outlook.days.length, 6);
  const quiet = kpModel(p, [], outlook.days, new Date("2026-12-02T15:00:00Z"));
  assert.equal(quiet.days.length, 6);
  assert.ok(quiet.days.every((d) => d.source === "outlook"));
  assert.ok(quiet.pYes > 0.1 && quiet.pYes < 0.4, `p ${quiet.pYes}`);

  const series = [{ t: new Date("2026-12-05T03:00:00Z"), kp: 4.67, kind: "predicted" as const }];
  const fc = kpModel(p, series, outlook.days, new Date("2026-12-03T00:00:00Z"));
  assert.equal(fc.days[0].source, "forecast");
  assert.ok(fc.days[0].p > 0.3);

  const fullDec5 = Array.from({ length: 8 }, (_, i) => ({ t: new Date(Date.parse("2026-12-05T00:00:00Z") + i * 3 * 3_600_000), kp: 2, kind: "observed" as const }));
  const seen = [...fullDec5, { t: new Date("2026-12-06T09:00:00Z"), kp: 5.33, kind: "observed" as const }];
  const hit = kpModel(p, seen, outlook.days, new Date("2026-12-06T12:00:00Z"));
  assert.equal(hit.alreadyHit, true);
  assert.equal(hit.pYes, 0.97);

  assert.throws(() => kpModel(p, [], [], new Date("2026-12-02T15:00:00Z")), (e: Error) => e instanceof NotYet && /No Kp forecast or outlook covers/.test(e.message));

  // A day already over is scored calm only with a full day of readings.
  assert.throws(() => kpModel(p, [], outlook.days, new Date("2026-12-06T12:00:00Z")), /Only 0 of 8 Kp readings for 2026-12-05/);
  // A gap inside what SWPC has published is a failure, not something to wait for.
  const gappy = outlook.days.filter((d) => d.day.toISOString().slice(0, 10) !== "2026-12-07");
  assert.throws(() => kpModel(p, [], gappy, new Date("2026-12-02T15:00:00Z")), (e: Error) => !(e instanceof NotYet) && /2026-12-07/.test(e.message));
});

test("Kp threshold: '5.00' is exact, a bare 'Kp 5' is held until the criteria say whether 5- counts", async () => {
  assert.equal(matchKp(kpMarket)!.exact, false);
  const live = market("Will NOAA SWPC's planetary K-index reach 5.00 or higher in any 3-hour period from Dec 5 to Dec 10, 2026 UTC?");
  const p = matchKp(live)!;
  assert.equal(p.exact, true);
  assert.equal(p.threshold, 5);
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url === KP_SERIES_URL) return new Response(JSON.stringify([["time_tag", "kp", "observed", "noaa_scale"], ["2026-12-02 12:00:00", "2.00", "observed", null]]));
    if (url === OUTLOOK_URL) return new Response(outlookText);
    return new Response("", { status: 404 });
  }) as typeof fetch;
  const held = await swpcKp.run(kpMarket, matchKp(kpMarket)!, new Date("2026-12-02T15:00:00Z"));
  assert.match(held.hold ?? "", /whether a 5- reading \(4\.67/);
  const ok = await swpcKp.run(live, p, new Date("2026-12-02T15:00:00Z"));
  assert.equal(ok.hold, undefined);
});

test("Kp exact only when the threshold itself has decimals", () => {
  const other = market("Will NOAA's planetary K-index reach Kp 5 or higher between Dec 5 and Dec 10, 2026?", {
    resolutionCriteria: '- "Yes, Kp 5 or higher": Wins if any reading is 5 or higher; SWPC reports values such as 2.33 and 4.67.',
  });
  assert.equal(matchKp(other)!.exact, false);
  const pinned = market("Will NOAA's planetary K-index reach Kp 5 or higher between Dec 5 and Dec 10, 2026?", {
    resolutionCriteria: '- "Yes, Kp 5 or higher": Wins if any 3-hour value is 5.00 or higher.',
  });
  assert.equal(matchKp(pinned)!.exact, true);
  const wrong = market("Will NOAA's planetary K-index reach Kp 5 or higher between Dec 5 and Dec 10, 2026?", {
    resolutionCriteria: '- "Yes, Kp 5 or higher": Wins if any 3-hour value is 6.00 or higher.',
  });
  assert.equal(matchKp(wrong)!.exact, false);
});

test("swpc-kp handler end to end", async () => {
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url === KP_SERIES_URL) return new Response(JSON.stringify([["time_tag", "kp", "observed", "noaa_scale"], ["2026-12-02 12:00:00", "2.00", "observed", null]]));
    if (url === OUTLOOK_URL) return new Response(outlookText);
    return new Response("", { status: 404 });
  }) as typeof fetch;
  const f = await swpcKp.run(kpMarket, matchKp(kpMarket)!, new Date("2026-12-02T15:00:00Z"));
  assert.match(f.facts[0], /27-day outlook \(issued 2026 Dec 01 0300 UTC\)/);
  assert.equal(f.factKey, "kp:2026-12-05:fc=none:ol=2026 Dec 01 0300 UTC");
  assert.equal(f.value, 4);
});

// ---------- Wikipedia article count ----------

const wikiMarket = market("Will English Wikipedia have 7,275,500 or more articles at 12:00 UTC on Dec 10, 2026?", {
  resolutionCriteria: '- "Yes, 7,275,500 or more": Wins if Special:Statistics shows at least 7,275,500 articles.',
});

test("matches the Wikipedia market", () => {
  const p = matchWikipedia(wikiMarket);
  assert.ok(p);
  assert.equal(p.threshold, 7_275_500);
  assert.equal(p.cmp, "gte");
  assert.equal(p.target.toISOString(), "2026-12-10T12:00:00.000Z");
  assert.equal(findHandler(wikiMarket)?.handler.name, "wikipedia");
});

test("Wikipedia model projects from our own readings and holds until 12 hours apart", () => {
  const p = matchWikipedia(wikiMarket)!;
  const short = wikiModel(p, [
    { series: "x", t: "2026-12-02T00:00:00Z", v: 7_271_000 },
    { series: "x", t: "2026-12-02T06:00:00Z", v: 7_271_150 },
  ]);
  assert.match(short.hold ?? "", /only 6 hours/);
  const m = wikiModel(p, [
    { series: "x", t: "2026-12-01T12:00:00Z", v: 7_271_000 },
    { series: "x", t: "2026-12-02T12:00:00Z", v: 7_271_600 },
  ]);
  assert.equal(m.hold, undefined);
  assert.ok(Math.abs(m.perDay - 600) < 1e-6);
  assert.ok(Math.abs(m.meanCount - (7_271_600 + 600 * 8)) < 1e-6);
  assert.ok(m.pYes > 0.5, `p ${m.pYes}`);
});

test("wikipedia handler stores a reading each run", async () => {
  globalThis.fetch = (async () => new Response(JSON.stringify({ query: { statistics: { articles: 7_271_000 } } }))) as unknown as typeof fetch;
  const p = matchWikipedia(wikiMarket)!;
  const f1 = await wikipedia.run(wikiMarket, p, new Date("2026-12-02T00:00:00Z"));
  assert.match(f1.hold ?? "", /only 0 hours/);
  globalThis.fetch = (async () => new Response(JSON.stringify({ query: { statistics: { articles: 7_271_300 } } }))) as unknown as typeof fetch;
  const f2 = await wikipedia.run(wikiMarket, p, new Date("2026-12-02T12:00:00Z"));
  assert.equal(f2.hold, undefined);
  assert.equal(readObservations("enwiki-articles").length, 2);
  assert.equal(recordObservation({ series: "enwiki-articles", t: "2026-12-02T12:10:00Z", v: 1 }), false); // too soon
  assert.match(f2.csv, /2026-12-02T12:00:00.000Z,7271300/);
});
