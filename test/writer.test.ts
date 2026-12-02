import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Finding } from "../src/handlers/types.ts";
import { directionIsGrounded, numbersAreGrounded, numbersIn, templateNote } from "../src/writer.ts";

const finding: Finding = {
  pYes: 0.12,
  facts: ["Grid minimum for 2026-12-04 is 43.7°F at 06:00 local standard time."],
  criterion: "The minimum temperature versus 46°F.",
  working: ["sd = 1.8 + 0.6 × 1.83 = 2.9°F", "P = 12%"],
  sources: [{ url: "https://api.weather.gov/gridpoints/OKX/33,37", label: "NWS grid", retrievedAt: "2026-12-02T15:00:00Z", publishedAt: "2026-12-02T14:01:22+00:00" }],
  csv: "a,b\n1,2",
  csvName: "grid.csv",
  factKey: "k",
};

test("template note has fact, source, criterion and working in order", () => {
  const n = templateNote(finding);
  const order = ["43.7°F", "Source: NWS grid", "Bears on:", "Working:", "grid.csv"].map((s) => n.indexOf(s));
  assert.ok(order.every((i) => i >= 0), n);
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  assert.ok(n.length < 8000);
  assert.ok(!/judge|forecaster/i.test(n));
});

test("number grounding rejects invented figures", () => {
  assert.deepEqual(numbersIn("1,234.5 and -3"), ["1234.5", "-3"]);
  const t = templateNote(finding);
  assert.equal(numbersAreGrounded("The grid minimum is 43.7°F, so P = 12%.", t), true);
  assert.equal(numbersAreGrounded("The grid minimum is 43.9°F.", t), false);
});

test("direction grounding rejects a flipped comparison or min/max word", () => {
  const t = "The minimum for 2026-12-04 is 43.7°F, below the 46°F threshold.";
  assert.equal(directionIsGrounded("Forecast minimum 43.7°F, below 46°F.", t), true);
  assert.equal(directionIsGrounded("Forecast maximum 43.7°F, below 46°F.", t), false);
  assert.equal(directionIsGrounded("Forecast minimum 43.7°F, above 46°F.", t), false);
});
