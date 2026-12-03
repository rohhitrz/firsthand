import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { decide, type GateInput } from "../src/gates.ts";

const cfg = { minEdge: 0.12, minConviction: 0.65, maxPerMarket: 2 };
const now = new Date("2026-12-02T15:00:00Z");
const base: GateInput = { pYes: 0.15, odds: 0.42, factKey: "k1", prior: [], entryState: null, tier: null, now };

test("passes a strong, new, one-sided finding", () => {
  const d = decide(base, cfg);
  assert.equal(d.submit, true, d.reasons.join("; "));
  assert.equal(d.side, "no");
});

test("holds when the edge or conviction is small", () => {
  assert.equal(decide({ ...base, pYes: 0.35 }, cfg).submit, false); // edge 0.07
  const weak = decide({ ...base, pYes: 0.4, odds: 0.6 }, cfg); // edge 0.2, conviction 0.6
  assert.equal(weak.submit, false);
  assert.ok(weak.reasons.some((r) => r.startsWith("conviction")));
});

test("holds when the push goes against our likely side", () => {
  // We think Yes 70%, market says 85%: evidence would push down, toward No.
  const d = decide({ ...base, pYes: 0.7, odds: 0.85 }, cfg);
  assert.equal(d.submit, false);
  assert.ok(d.reasons.some((r) => r.includes("push down")));
});

test("respects entry-state, tier, cap, side, duplicates and spacing", () => {
  const closed = decide({ ...base, entryState: { canSubmit: false, reason: "closed", remainingOnMarket: 0 } }, cfg);
  assert.ok(closed.reasons.some((r) => r.includes("closed")));
  assert.equal(decide({ ...base, tier: "restricted" }, cfg).submit, false);

  const old = "2026-12-01T00:00:00Z";
  assert.equal(decide({ ...base, prior: [{ side: "no", factKey: "k0", at: old }] }, cfg).submit, true);
  assert.equal(decide({ ...base, prior: [{ side: "yes", factKey: "k0", at: old }] }, cfg).submit, false);
  assert.equal(decide({ ...base, prior: [{ side: "no", factKey: "k1", at: old }] }, cfg).submit, false);
  assert.equal(decide({ ...base, prior: [{ side: "no", factKey: "k0", at: "2026-12-02T10:00:00Z" }] }, cfg).submit, false);
  assert.equal(
    decide({ ...base, prior: [{ side: "no", factKey: "a", at: old }, { side: null, factKey: null, at: old }] }, cfg).submit,
    false,
  );
});

test("holds a handler-flagged finding and a repeat whose number barely moved", () => {
  const held = decide({ ...base, hold: "a trend alone is too weak past 2 days" }, cfg);
  assert.equal(held.submit, false);
  assert.ok(held.reasons.includes("a trend alone is too weak past 2 days"));

  const earlier = { side: "no" as const, factKey: "k0", at: "2026-12-01T15:00:00Z", value: 43.7 };
  const same = decide({ ...base, value: 44.2, minChange: 1, prior: [earlier] }, cfg);
  assert.equal(same.submit, false);
  assert.ok(same.reasons.some((r) => r.startsWith("the headline value moved")));
  const moved = decide({ ...base, value: 42.4, minChange: 1, prior: [earlier] }, cfg);
  assert.equal(moved.submit, true, moved.reasons.join("; "));
});

test("a rejected submission blocks its own fact and value, but not the count, side or spacing", () => {
  const rejected = { side: "yes" as const, factKey: "k1", value: 10, at: now.toISOString(), rejected: true };
  const again = decide({ ...base, prior: [rejected] }, cfg);
  assert.equal(again.submit, false);
  assert.match(again.reasons.join("; "), /sent and rejected/);
  // A new fact: the rejected one doesn't count toward the limit, its side or the 12h spacing.
  const fresh = decide({ ...base, factKey: "k2", prior: [rejected, { ...rejected, factKey: "k0" }] }, cfg);
  assert.equal(fresh.submit, true, fresh.reasons.join("; "));
  // But the same number again is still the same evidence.
  const same = decide({ ...base, factKey: "k2", value: 10.2, minChange: 1, prior: [rejected] }, cfg);
  assert.match(same.reasons.join("; "), /headline value moved/);
});

test("a figure just under a limit is printed with enough decimals to show it", () => {
  const d = decide({ ...base, pYes: 0.3533, odds: 0.6 }, cfg); // conviction 0.6467
  assert.match(d.reasons.join("; "), /conviction 0\.647 is under 0\.65/);
});

test("a duplicate verdict frees the slot and the spacing but still blocks its fact and keeps the side", () => {
  const dup = { side: "no" as const, factKey: "k1", value: 10, at: now.toISOString(), duplicate: true };
  assert.match(decide({ ...base, prior: [dup] }, cfg).reasons.join("; "), /judged a duplicate/);
  const fresh = decide({ ...base, factKey: "k2", prior: [dup, { ...dup, factKey: "k0" }] }, cfg);
  assert.equal(fresh.submit, true, fresh.reasons.join("; "));
  const flipped = decide({ ...base, pYes: 0.85, odds: 0.5, factKey: "k2", prior: [{ ...dup, factKey: "k0" }] }, cfg);
  assert.match(flipped.reasons.join("; "), /other side/);
});
