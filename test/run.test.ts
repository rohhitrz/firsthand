import "./setup.ts";
import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { test } from "node:test";
import type { Config } from "../src/config.ts";
import { log, readLog } from "../src/log.ts";
import { priorFromLog, runOnce } from "../src/run.ts";

const fixture = readFileSync(new URL("./fixtures/markets.sample.json", import.meta.url), "utf8");

const cfg: Config = {
  evidenceUrl: "https://delphi.fyi/v1",
  feedbackUrl: "https://feedback.delphi.fyi",
  marketsUrl: "https://competition.delphi.fyi/markets.json",
  apiKey: null,
  wallet: null,
  agentId: "firsthand",
  agentHarness: "firsthand-node",
  agentModel: "template",
  anthropicKey: null,
  writerModel: null,
  githubToken: null,
  minEdge: 0.12,
  minConviction: 0.65,
  maxPerMarket: 2,
  skipHandlers: [],
};

test("dry run without keys computes and prints, sends nothing", async () => {
  const calls: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push(`${init?.method ?? "GET"} ${url}`);
    if (url.endsWith("markets.json")) return new Response(fixture);
    if (url.includes("/points/")) {
      return new Response(JSON.stringify({ properties: { forecastGridData: "https://api.weather.gov/gridpoints/OKX/33,37", gridId: "OKX", gridX: 33, gridY: 37 } }));
    }
    if (url.includes("/gridpoints/")) {
      const values = [];
      for (let h = 0; h < 72; h++) {
        const t = new Date(Date.parse("2026-12-03T00:00:00Z") + h * 3_600_000);
        values.push({ validTime: `${t.toISOString()}/PT1H`, value: 6 });
      }
      return new Response(JSON.stringify({ properties: { updateTime: "2026-12-02T14:01:22+00:00", temperature: { uom: "wmoUnit:degC", values } } }));
    }
    return new Response("nope", { status: 404 });
  }) as typeof fetch;
  const out: string[] = [];
  const realLog = console.log;
  console.log = (s: string) => void out.push(s);
  try {
    await runOnce(cfg, { dry: true, now: new Date("2026-12-02T15:00:00Z") });
  } finally {
    globalThis.fetch = real;
    console.log = realLog;
  }
  const text = out.join("\n");
  assert.match(text, /WOULD SUBMIT/, text);
  assert.ok(calls.every((c) => c.startsWith("GET ")), "a dry run only reads");
  assert.ok(!calls.some((c) => c.includes("delphi.fyi/v1")), "no Delphi API calls without a key");
  const sub = readLog().find((e) => e.type === "submission");
  assert.ok(sub && sub.type === "submission" && sub.dry && sub.side === "no");
});

test("a switched-off handler is skipped before it fetches anything", async () => {
  rmSync(process.env.FIRSTHAND_RUNS_DIR!, { recursive: true, force: true });
  const calls: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    if (url.endsWith("markets.json")) return new Response(fixture);
    return new Response("nope", { status: 404 });
  }) as typeof fetch;
  const realLog = console.log;
  console.log = () => {};
  try {
    await runOnce({ ...cfg, skipHandlers: ["nws-temp"] }, { dry: true, now: new Date("2026-12-02T15:00:00Z") });
  } finally {
    globalThis.fetch = real;
    console.log = realLog;
  }
  assert.ok(!calls.some((c) => c.includes("weather.gov")), calls.join("\n"));
  assert.ok(!readLog().some((e) => e.type === "submission"));
  assert.ok(readLog().some((e) => e.type === "skip" && e.reason === "handler_off"));
});

/** A live pass against a stubbed Delphi that has `left` submits left this hour. */
interface LiveOpts {
  postStatus?: number;
  error429?: { code: string; limit?: string };
  entry?: Record<string, unknown>;
  keepLog?: boolean;
  /** submitsLeftThisHour for the 2nd, 3rd, ... /limits read (the first is `left`). */
  laterLeft?: number[];
  limitsMissing?: boolean;
}

async function livePass(left: number, opts: LiveOpts = {}) {
  if (!opts.keepLog) rmSync(process.env.FIRSTHAND_RUNS_DIR!, { recursive: true, force: true }); // a clean log for each case
  let limitsReads = 0;
  const posts: RequestInit[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url.endsWith("markets.json")) return new Response(fixture);
    if (url.endsWith("/v1/terms")) return Response.json({ version: "2026-11-18", url: "https://delphi.fyi/tos", acceptedAt: "2026-12-02T15:30:00Z" });
    if (url.endsWith("/v1/limits")) {
      const n = limitsReads++;
      if (opts.limitsMissing) return Response.json({ standing: { tier: "standard", submissionsPerMarket: 3, restrictedReasons: [] } });
      return Response.json({
        submitsPerHour: 5,
        submitsLeftThisHour: n === 0 ? left : (opts.laterLeft?.[n - 1] ?? left),
        hourEndsAt: "2026-12-02T16:00:00.000Z",
        standing: { tier: "standard", submissionsPerMarket: 3, restrictedReasons: [] },
      });
    }
    if (url.includes("/entry-state")) return Response.json(opts.entry ?? { canSubmit: true, remainingOnMarket: 3 });
    if (url.includes("/v1/submissions?")) return Response.json({ items: [], nextCursor: null });
    if (method === "POST" && url.endsWith("/v1/submissions")) {
      posts.push(init!);
      if (opts.postStatus === 429 || opts.error429) {
        const e = opts.error429 ?? { code: "rate_limited", limit: "hourly" };
        return Response.json({ error: { ...e, message: "limit", retryable: true, retryAfterSeconds: 120 } }, { status: 429 });
      }
      return Response.json({ id: `sub_${posts.length}`, status: "queued" }, { status: 202 });
    }
    if (url.includes("/points/")) {
      return Response.json({ properties: { forecastGridData: "https://api.weather.gov/gridpoints/OKX/33,37", gridId: "OKX", gridX: 33, gridY: 37 } });
    }
    if (url.includes("/gridpoints/")) {
      const values = [];
      for (let h = 0; h < 72; h++) values.push({ validTime: `${new Date(Date.parse("2026-12-03T00:00:00Z") + h * 3_600_000).toISOString()}/PT1H`, value: 6 });
      return Response.json({ properties: { updateTime: "2026-12-02T14:01:22+00:00", temperature: { uom: "wmoUnit:degC", values } } });
    }
    return new Response("nope", { status: 404 });
  }) as typeof fetch;
  const out: string[] = [];
  const realLog = console.log;
  console.log = (s: string) => void out.push(s);
  try {
    const r = await runOnce({ ...cfg, apiKey: "test-key" }, { dry: false, now: new Date("2026-12-02T15:40:00Z") });
    return { r, posts, text: out.join("\n") };
  } finally {
    globalThis.fetch = real;
    console.log = realLog;
  }
}

test("live pass submits while the hour has room, with a stable idempotency key", async () => {
  const { r, posts, text } = await livePass(1);
  assert.equal(posts.length, 1, text);
  assert.equal(r.submitted, 1);
  assert.equal(r.nextPassAt, undefined);
  const key = new Headers(posts[0].headers).get("Idempotency-Key");
  assert.match(key ?? "", /^[0-9a-f]{64}$/);
  assert.match(text, /1 of 5 submits left this hour/);
});

test("live pass queues instead of posting when the hourly limit is used up", async () => {
  const { r, posts, text } = await livePass(0);
  assert.equal(posts.length, 0, "nothing is posted once the hour is used up");
  assert.equal(r.deferred, 1);
  assert.equal(r.nextPassAt?.toISOString(), "2026-12-02T16:01:00.000Z");
  assert.match(text, /hourly submit limit is used up; queued for the next pass/);
  assert.ok(readLog().some((e) => e.type === "skip" && e.reason.startsWith("deferred:")));
});

test("a 429 rate_limited from Delphi is queued, not reported as an error", async () => {
  const { r, posts, text } = await livePass(3, { postStatus: 429 });
  assert.equal(posts.length, 1);
  assert.equal(r.deferred, 1);
  assert.ok(r.nextPassAt);
  assert.doesNotMatch(text, /Delphi error/);
});

test("a forecast that doesn't reach the target day yet is a quiet hold, not an error", async () => {
  rmSync(process.env.FIRSTHAND_RUNS_DIR!, { recursive: true, force: true });
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("markets.json")) return new Response(fixture);
    if (url.includes("/points/")) {
      return new Response(JSON.stringify({ properties: { forecastGridData: "https://api.weather.gov/gridpoints/OKX/33,37", gridId: "OKX", gridX: 33, gridY: 37 } }));
    }
    if (url.includes("/gridpoints/")) {
      const values = [{ validTime: "2026-12-02T00:00:00Z/PT12H", value: 6 }];
      return new Response(JSON.stringify({ properties: { updateTime: "2026-12-02T14:01:22+00:00", temperature: { uom: "wmoUnit:degC", values } } }));
    }
    return new Response("nope", { status: 404 });
  }) as typeof fetch;
  const out: string[] = [];
  const realLog = console.log;
  console.log = (s: string) => void out.push(s);
  try {
    await runOnce(cfg, { dry: true, now: new Date("2026-12-02T15:00:00Z") });
  } finally {
    globalThis.fetch = real;
    console.log = realLog;
  }
  const text = out.join("\n");
  assert.match(text, /hold: the NWS grid forecast does not reach .* yet; trying again next pass/, text);
  assert.doesNotMatch(text.split("Kaub")[0], /could not compute/);
  assert.ok(readLog().some((e) => e.type === "skip" && e.reason.startsWith("not_yet:")));
  // The cutoff is 14 hours away, so the hold is flagged.
  assert.match(text, /warning: still waiting on data after 1 pass\(es\) and the evidence cutoff is 14\.0 h away/);
});

test("a day that is partly over is a failure, not a hold", async () => {
  rmSync(process.env.FIRSTHAND_RUNS_DIR!, { recursive: true, force: true });
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("markets.json")) return new Response(fixture);
    if (url.includes("/points/")) {
      return new Response(JSON.stringify({ properties: { forecastGridData: "https://api.weather.gov/gridpoints/OKX/33,37", gridId: "OKX", gridX: 33, gridY: 37 } }));
    }
    if (url.includes("/gridpoints/")) {
      // Starts mid-way through the market's day (Dec 4, 05:00Z to Dec 5, 05:00Z) and runs past it.
      const values = [{ validTime: "2026-12-04T18:00:00Z/PT48H", value: 6 }];
      return new Response(JSON.stringify({ properties: { updateTime: "2026-12-04T18:01:22+00:00", temperature: { uom: "wmoUnit:degC", values } } }));
    }
    return new Response("nope", { status: 404 });
  }) as typeof fetch;
  const out: string[] = [];
  const realLog = console.log;
  console.log = (s: string) => void out.push(s);
  try {
    await runOnce(cfg, { dry: true, now: new Date("2026-12-02T15:00:00Z") });
  } finally {
    globalThis.fetch = real;
    console.log = realLog;
  }
  assert.match(out.join("\n").split("Kaub")[0], /could not compute .*too few hours/);
});

test("an entry-state block that isn't the hourly limit skips the market and leaves the budget alone", async () => {
  const { r, posts, text } = await livePass(3, { entry: { canSubmit: false, reason: "not_open", remainingOnMarket: 3 } });
  assert.equal(posts.length, 0);
  assert.equal(r.deferred, 0);
  assert.match(text, /skip: entry-state says not_open/);
});

test("entry-state rate_limited queues the finding for the next pass", async () => {
  const { r, posts } = await livePass(3, { entry: { canSubmit: false, reason: "rate_limited", remainingOnMarket: 3, rateLimit: { resetAt: "2026-12-02T16:00:00.000Z" } } });
  assert.equal(posts.length, 0);
  assert.equal(r.deferred, 1);
  assert.equal(r.nextPassAt?.toISOString(), "2026-12-02T16:01:00.000Z");
});

test("a 429 that isn't the hourly limit waits for that market only, and the retry uses a new key", async () => {
  const first = await livePass(3, { error429: { code: "rate_limited", limit: "bytes_24h" } });
  assert.equal(first.r.deferred, 1);
  assert.match(first.text, /Delphi said rate_limited \(bytes_24h\)/);
  const second = await livePass(3, { keepLog: true });
  assert.equal(second.posts.length, 1);
  const k1 = new Headers(first.posts[0].headers).get("Idempotency-Key");
  const k2 = new Headers(second.posts[0].headers).get("Idempotency-Key");
  assert.notEqual(k1, k2, "a fresh key after a 429");
});

test("the budget is re-read just before a submit", async () => {
  const { r, posts, text } = await livePass(2, { laterLeft: [0] });
  assert.equal(posts.length, 0, text);
  assert.equal(r.deferred, 1);
});

test("a /limits answer without the hourly fields is logged and still runs", async () => {
  const { posts, text } = await livePass(3, { limitsMissing: true });
  assert.match(text, /has no submitsLeftThisHour or hourEndsAt/);
  assert.equal(posts.length, 1);
});

test("a submission later rejected stays in the prior list, marked, so its fact is not resent", () => {
  rmSync(process.env.FIRSTHAND_RUNS_DIR!, { recursive: true, force: true });
  const base = { type: "submission" as const, market: "0xm", handler: "x", side: "yes" as const, pYes: 0.8, odds: 0.5, value: null, status: "queued", dry: false };
  log({ ...base, factKey: "a", id: "s1" });
  log({ ...base, factKey: "b", id: "s2" });
  log({ type: "result", id: "s1", market: "0xm", status: "rejected" });
  const prior = priorFromLog(readLog(), "0xm");
  assert.deepEqual(prior.map((p) => [p.factKey, p.rejected ?? false]), [["a", true], ["b", false]]);
});
