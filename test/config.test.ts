import "./setup.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { delphiUrl, loadConfig, parseEnv } from "../src/config.ts";
import { DelphiClient } from "../src/delphi.ts";
import { readQueue } from "../src/feedback.ts";

test("Delphi URL overrides must be https on delphi.fyi", () => {
  assert.equal(delphiUrl("X", "https://delphi.fyi/v1/"), "https://delphi.fyi/v1");
  assert.equal(delphiUrl("X", "https://feedback.delphi.fyi"), "https://feedback.delphi.fyi");
  for (const bad of ["http://delphi.fyi/v1", "https://delphi.fyi.evil.com/v1", "https://evildelphi.fyi", "https://user@delphi.fyi", "https://delphi.fyi:8443", "not a url"]) {
    assert.throws(() => delphiUrl("X", bad), /DELPHI|X/, bad);
  }
});

test("idempotency key is stable per market and fact", () => {
  const a = DelphiClient.idempotencyKey("0xABC", "nws-grid:OKX:1");
  assert.equal(a, DelphiClient.idempotencyKey("0xabc", "nws-grid:OKX:1"));
  assert.notEqual(a, DelphiClient.idempotencyKey("0xabc", "nws-grid:OKX:2"));
  assert.match(a, /^[0-9a-f]{64}$/);
});

test("a broken feedback queue line is skipped, not fatal", () => {
  const dir = process.env.FIRSTHAND_FEEDBACK_DIR!;
  mkdirSync(dir, { recursive: true });
  writeFileSync(`${dir}/queue.jsonl`, `{"key":"a","area":"api","title":"t","text":"x","queuedAt":"2026-12-02"}\n{"key":"b","ar\n`);
  assert.deepEqual(readQueue().map((i) => i.key), ["a"]);
});

test(".env reader: empty lines don't swallow the next one; CRLF, BOM, quotes and comments", () => {
  const env = parseEnv("\uFEFF# gates\r\nGITHUB_TOKEN=\r\nFIRSTHAND_MIN_CONVICTION=0.60\r\nA='x y'\nB=\"q\" \nC=3 # note\nexport D=4\nnot a line\n");
  assert.deepEqual(env, { GITHUB_TOKEN: "", FIRSTHAND_MIN_CONVICTION: "0.60", A: "x y", B: "q", C: "3", D: "4" });
});

test(".env fills a variable the shell holds empty, but a set one wins; release markets are off by default", () => {
  const dir = process.env.FIRSTHAND_STATE_DIR!;
  mkdirSync(dir, { recursive: true });
  const file = `${dir}/test.env`;
  writeFileSync(file, "FIRSTHAND_MIN_CONVICTION=0.60\nFIRSTHAND_MIN_EDGE=0.2\n");
  const keep = { c: process.env.FIRSTHAND_MIN_CONVICTION, e: process.env.FIRSTHAND_MIN_EDGE, s: process.env.FIRSTHAND_SKIP_HANDLERS };
  process.env.FIRSTHAND_MIN_CONVICTION = "";
  process.env.FIRSTHAND_MIN_EDGE = "0.15";
  delete process.env.FIRSTHAND_SKIP_HANDLERS;
  try {
    const cfg = loadConfig(file);
    assert.equal(cfg.minConviction, 0.6);
    assert.equal(cfg.minEdge, 0.15);
    assert.deepEqual(cfg.skipHandlers, ["releases"]);
    process.env.FIRSTHAND_SKIP_HANDLERS = "none";
    assert.deepEqual(loadConfig(file).skipHandlers, []);
  } finally {
    for (const [k, v] of [["FIRSTHAND_MIN_CONVICTION", keep.c], ["FIRSTHAND_MIN_EDGE", keep.e], ["FIRSTHAND_SKIP_HANDLERS", keep.s]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});
