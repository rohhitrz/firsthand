import "./setup.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { Config } from "../src/config.ts";
import { readLog } from "../src/log.ts";
import { runOnce } from "../src/run.ts";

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
