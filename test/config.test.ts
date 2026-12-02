import "./setup.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { delphiUrl } from "../src/config.ts";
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
