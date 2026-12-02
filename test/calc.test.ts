import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { cToF, horizonSd, linearFit, normCdf, probAtLeast, probReported } from "../src/calc.ts";

const near = (a: number, b: number, eps = 1e-4) => assert.ok(Math.abs(a - b) < eps, `${a} !~ ${b}`);

test("normCdf matches known values", () => {
  near(normCdf(0), 0.5);
  near(normCdf(1.959964), 0.975);
  near(normCdf(-1), 0.158655);
  near(normCdf(3), 0.99865);
});

test("probAtLeast handles zero spread", () => {
  assert.equal(probAtLeast(10, 11, 0), 1);
  assert.equal(probAtLeast(10, 9, 0), 0);
});

test("probReported uses the rounding boundary", () => {
  // Reported whole degrees: ">= 46" means true >= 45.5. With mean exactly 45.5, that is 50%.
  near(probReported("gte", 46, 45.5, 2), 0.5);
  // "> 46" means reported >= 47, i.e. true >= 46.5.
  near(probReported("gt", 46, 46.5, 2), 0.5);
  // "<= 46" is the complement of "> 46".
  near(probReported("lte", 46, 46.5, 2), 0.5);
  // "< 85" is the complement of ">= 85".
  near(probReported("lt", 85, 84.5, 3), 0.5);
  near(probReported("lt", 85, 80, 3) + probReported("gte", 85, 80, 3), 1);
  // Continuous reading (step 0).
  near(probReported("gt", 0, 0, 1, 0), 0.5);
});

test("linearFit recovers an exact line", () => {
  const f = linearFit([0, 1, 2, 3], [5, 7, 9, 11]);
  near(f.slope, 2);
  near(f.intercept, 5);
  near(f.residualSd, 0);
  assert.throws(() => linearFit([1], [1]));
});

test("horizonSd grows with lead and has a floor", () => {
  near(horizonSd(1.8, 0.6, 0), 1.8);
  near(horizonSd(1.8, 0.6, 2), 3.0);
  near(horizonSd(1.8, 0.6, -1), 1.8);
});

test("cToF", () => {
  near(cToF(0), 32);
  near(cToF(-40), -40);
  near(cToF(7.5), 45.5);
});
