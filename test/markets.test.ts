import "./setup.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parseComparator, parseDateWords, parseTargetInstant, triageReason, type Market } from "../src/markets.ts";

const markets = JSON.parse(readFileSync(new URL("./fixtures/markets.sample.json", import.meta.url), "utf8")) as Market[];
const kaub = markets[0];
const centralPark = markets[1];
const turkey = markets[2];

test("fixture has the real markets.json shape", () => {
  for (const m of markets) {
    assert.match(m.address, /^0x[0-9a-f]{40}$/);
    assert.equal(typeof m.odds.yes, "number");
    assert.ok(Array.isArray(m.dataSources));
  }
});

test("triage keeps open markets before cutoff inside the odds band", () => {
  const now = new Date("2026-12-02T15:00:00Z");
  assert.equal(triageReason(kaub, { now }), null);
  assert.equal(triageReason(centralPark, { now }), null);
  assert.equal(triageReason(turkey, { now }), "evidence_closed");
  assert.equal(triageReason(centralPark, { now: new Date("2026-12-03T05:00:00Z") }), "past_cutoff");
  assert.equal(triageReason({ ...kaub, odds: { yes: 0.9, no: 0.1 } }, { now }), "odds_out_of_band");
});

test("date and time parsing from questions", () => {
  assert.deepEqual(parseDateWords("on Dec 4, 2026 be"), { y: 2026, m: 11, d: 4 });
  assert.deepEqual(parseDateWords("on December 10 2026"), { y: 2026, m: 11, d: 10 });
  assert.equal(parseDateWords("no date here"), null);
  assert.equal(parseTargetInstant(kaub.question)?.toISOString(), "2026-12-07T12:00:00.000Z");
});

test("comparator words", () => {
  assert.equal(parseComparator("46°F or higher per the NWS"), "gte");
  assert.equal(parseComparator("read below 85 cm"), "lt");
  assert.equal(parseComparator("17.5 ft or above"), "gte");
  assert.equal(parseComparator("at or below 3"), "lte");
  assert.equal(parseComparator("above 0°C"), "gt");
});
