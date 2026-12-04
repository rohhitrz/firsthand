import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { esriGdp, matchEsriGdp } from "../src/handlers/esri-gdp.ts";
import { findHandler } from "../src/handlers/index.ts";
import { inegiInpc, matchInegiInpc } from "../src/handlers/inegi-inpc.ts";
import type { Market } from "../src/markets.ts";

function market(question: string, extra: Partial<Market> = {}): Market {
  return {
    address: "0x" + "2".repeat(40),
    question,
    category: "test",
    status: "open",
    odds: { yes: 0.5, no: 0.5 },
    closesAt: "2026-12-09T00:00:00Z",
    evidenceCutoffAt: "2026-12-06T12:00:00Z",
    evidenceOpen: true,
    resolutionCriteria: "",
    dataSources: [],
    settled: null,
    ...extra,
  };
}

const japan = market("Will Japan's ESRI second preliminary Jul-Sep 2026 real GDP show q/q annualized growth ≥ 0.0%?");
const mexico = market("Will INEGI report Mexico's Nov 2026 annual INPC inflation at ≥3.80%?");
const before = new Date("2026-12-04T06:00:00Z");

test("the Japan GDP market matches and other GDP questions don't", () => {
  assert.deepEqual(matchEsriGdp(japan), { cmp: "gte", threshold: 0 });
  assert.equal(matchEsriGdp(market("Will Japan's ESRI second preliminary Q3 2026 GDP be at or above 0.0%?"))?.threshold, 0);
  assert.equal(matchEsriGdp(market("Will Japan's first preliminary Jul-Sep 2026 GDP be ≥ 0.0%?")), null);
  assert.equal(matchEsriGdp(market("Will UK GDP for Oct 2026 grow ≥ 0.1%?")), null);
  assert.equal(findHandler(japan)?.handler.name, "esri-gdp");
});

test("Japan: the three forecasts average 0.13% and lean Yes at the 0.0% line", async () => {
  const f = await esriGdp.run(japan, matchEsriGdp(japan)!, before);
  assert.ok(f.pYes > 0.6 && f.pYes < 0.75, `pYes ${f.pYes}`);
  assert.equal(f.value, 0.13);
  assert.equal(f.hold, undefined);
  assert.equal(f.sources.length, 3);
  assert.match(f.csv.split("\n")[0], /^house,published/);
  const after = await esriGdp.run(japan, matchEsriGdp(japan)!, new Date("2026-12-08T00:00:00Z"));
  assert.ok(after.hold);
});

test("the Mexico November inflation market matches and half-month or core questions don't", () => {
  assert.deepEqual(matchInegiInpc(mexico), { cmp: "gte", threshold: 3.8 });
  assert.equal(matchInegiInpc(market("Will INEGI report Mexico's first half of Nov 2026 annual INPC at ≥3.90%?")), null);
  assert.equal(matchInegiInpc(market("Will INEGI report Mexico's Nov 2026 annual core inflation at ≥3.70%?")), null);
  assert.equal(matchInegiInpc(market("Will INEGI report Mexico's Dec 2026 annual INPC inflation at ≥3.80%?")), null);
  assert.equal(findHandler(mexico)?.handler.name, "inegi-inpc");
});

test("Mexico: past second-half moves and the break-even come out of the published levels", async () => {
  const f = await inegiInpc.run(mexico, matchInegiInpc(mexico)!, before);
  const text = f.facts.join("\n");
  assert.match(text, /\+0\.2[45]% in 2025 and -0\.1[12]% in 2024/);
  assert.match(text, /move -0\.0[67]% or more/);
  assert.ok(f.pYes > 0.7 && f.pYes < 0.9, `pYes ${f.pYes}`);
  assert.equal(f.hold, undefined);
  // A higher line flips it.
  const high = market("Will INEGI report Mexico's Nov 2026 annual INPC inflation at ≥4.00%?");
  const g = await inegiInpc.run(high, matchInegiInpc(high)!, before);
  assert.ok(g.pYes < 0.2, `pYes ${g.pYes}`);
  const after = await inegiInpc.run(mexico, matchInegiInpc(mexico)!, new Date("2026-12-09T12:00:00Z"));
  assert.ok(after.hold);
});
