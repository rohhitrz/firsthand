import type { Config } from "./config.ts";
import { DelphiClient, DelphiError, type EntryState } from "./delphi.ts";
import { queueFeedback } from "./feedback.ts";
import { decide, type PriorSubmission } from "./gates.ts";
import { findHandler } from "./handlers/index.ts";
import { NotYet } from "./handlers/types.ts";
import { HttpError } from "./http.ts";
import { latestResults, liveSubmissions, log, readLog } from "./log.ts";
import { byCutoff, fetchMarkets, triageReason, type Market } from "./markets.ts";
import { noteSeenMarkets } from "./state.ts";
import { writeNote } from "./writer.ts";

/** After this many 429 answers to the same fact, stop retrying it and say so. */
const MAX_429_TRIES = 3;

export interface RunOptions {
  dry: boolean;
  only?: string; // market address or handler name
  now?: Date;
}

const say = (s: string) => console.log(s);

export interface RunResult {
  /** Set when a finding that passed the gates was held for Delphi's hourly cap: run again at this time. */
  nextPassAt?: Date;
  submitted: number;
  deferred: number;
}

/** One pass: read markets, compute, gate, write and (unless dry) submit. */
export async function runOnce(cfg: Config, opts: RunOptions): Promise<RunResult> {
  const now = opts.now ?? new Date();
  const client = cfg.apiKey ? new DelphiClient(cfg) : null;
  if (!opts.dry && !client) throw new Error("A live run needs DELPHI_API_ACCESS_KEY in .env. Use `npm run dry` to try it without keys.");

  let tier: string | null = null;
  // Delphi's per-hour submit budget. Markets are taken soonest cutoff first, so when the hour
  // runs out it is the later markets that wait for the next pass, not the urgent ones.
  let left: number | null = null;
  let hourEndsAt: Date | null = null;
  let maxPerMarket = cfg.maxPerMarket;
  const result: RunResult = { submitted: 0, deferred: 0 };
  if (client) {
    const ok = await preflight(client);
    if (!ok.ok && !opts.dry) return result;
    tier = ok.tier;
    left = ok.left;
    hourEndsAt = ok.hourEndsAt;
    if (ok.perMarket !== null) maxPerMarket = Math.min(maxPerMarket, ok.perMarket);
  }
  const defer = (m: Market, handler: string, why: string, at: Date | null, extra: { factKey?: string; http429?: boolean } = {}) => {
    result.deferred++;
    const next = at ?? new Date(now.getTime() + 60 * 60_000);
    if (!result.nextPassAt || next.getTime() < result.nextPassAt.getTime()) result.nextPassAt = next;
    say(`  wait: ${why}; queued for the next pass at ${next.toISOString()}`);
    log({ type: "skip", market: m.address, handler, reason: `deferred: ${why}`, ...extra });
  };
  /** Re-reads the hourly budget just before a submit; another run may have used some of it. */
  const refreshBudget = async () => {
    if (!client || left === null) return;
    try {
      const l = await client.limits();
      if (typeof l.submitsLeftThisHour === "number") left = l.submitsLeftThisHour;
      if (l.hourEndsAt && !Number.isNaN(Date.parse(l.hourEndsAt))) hourEndsAt = new Date(l.hourEndsAt);
    } catch {
      // keep the local count; a 429 on submit still stops us
    }
  };

  const markets = (await fetchMarkets(cfg.marketsUrl)).sort(byCutoff);
  const candidates: { m: Market; handler: ReturnType<typeof findHandler> }[] = [];
  for (const m of markets) {
    const h = findHandler(m);
    if (!h) continue;
    if (opts.only && opts.only !== m.address && opts.only !== h.handler.name) continue;
    if (cfg.skipHandlers.includes(h.handler.name) && opts.only !== h.handler.name) {
      log({ type: "skip", market: m.address, handler: h.handler.name, reason: "handler_off" });
      continue;
    }
    const why = triageReason(m, { now });
    if (why) {
      log({ type: "skip", market: m.address, handler: h.handler.name, reason: why });
      continue;
    }
    candidates.push({ m, handler: h });
  }
  say(`${markets.length} markets, ${candidates.length} open with a handler.${opts.dry ? " Dry run: nothing is sent." : ""}`);
  const fresh = noteSeenMarkets(markets.map((m) => m.address));
  for (const m of markets) {
    const why = triageReason(m, { now });
    if (!fresh?.has(m.address) || findHandler(m) || why === "evidence_closed" || why === "past_cutoff") continue;
    say(`New market with no handler: ${m.question} (cutoff ${m.evidenceCutoffAt})`);
    log({ type: "note", message: `new market without a handler: ${m.address} ${m.question}` });
  }

  const events = readLog();
  for (const { m, handler } of candidates) {
    const h = handler!;
    say(`\n— ${m.question}\n  ${m.address} · odds Yes ${(m.odds.yes * 100).toFixed(1)}% · evidence cutoff ${m.evidenceCutoffAt} · ${h.handler.name}`);

    let entry: EntryState | null = null;
    let prior: PriorSubmission[] = priorFromLog(events, m.address);
    if (client) {
      try {
        entry = await client.entryState(m.address);
        prior = mergePrior(prior, await client.listSubmissions(m.address));
      } catch (err) {
        report(err, m);
        if (!opts.dry) continue;
      }
      if (entry && !entry.canSubmit && entry.reason === "rate_limited") {
        const kind = entry.rateLimit?.limit ?? null;
        const resetAt = entry.rateLimit?.resetAt && !Number.isNaN(Date.parse(entry.rateLimit.resetAt)) ? new Date(entry.rateLimit.resetAt) : null;
        if (kind === null || kind === "hourly") {
          // Only the account's hourly limit is in the way: still compute and gate, and queue it if it passes.
          left = 0;
          if (resetAt) hourEndsAt = resetAt;
          entry = { ...entry, canSubmit: true };
        } else {
          // Some other limit (call rate, file bytes, ...): this market waits; the rest of the pass goes on.
          defer(m, h.handler.name, `entry-state says rate_limited (${kind})`, resetAt ? new Date(resetAt.getTime() + 5_000) : null);
          continue;
        }
      }
      if (entry && !entry.canSubmit) {
        say(`  skip: entry-state says ${entry.reason ?? "cannot submit"}`);
        log({ type: "skip", market: m.address, handler: h.handler.name, reason: `entry-state:${entry.reason}` });
        continue;
      }
    }

    let finding;
    try {
      finding = await h.handler.run(m, h.params, now);
    } catch (err) {
      if (err instanceof NotYet) {
        say(`  hold: ${err.message}; trying again next pass`);
        log({ type: "skip", market: m.address, handler: h.handler.name, reason: `not_yet: ${err.message.slice(0, 200)}` });
        const held = events.filter((e) => e.type === "skip" && e.market === m.address && e.reason.startsWith("not_yet:")).length + 1;
        const hoursLeft = (Date.parse(m.evidenceCutoffAt) - now.getTime()) / 3_600_000;
        if (hoursLeft < 24) {
          const msg = `still waiting on data after ${held} pass(es) and the evidence cutoff is ${hoursLeft.toFixed(1)} h away`;
          say(`  warning: ${msg}`);
          log({ type: "note", message: `${m.address} (${h.handler.name}): ${msg}` });
        }
        continue;
      }
      say(`  skip: could not compute (${String(err).slice(0, 160)})`);
      log({ type: "skip", market: m.address, handler: h.handler.name, reason: `compute_failed: ${String(err).slice(0, 200)}` });
      if (err instanceof HttpError && err.status >= 500) {
        queueFeedback({
          key: `source-5xx:${new URL(err.url).host}`,
          area: "other",
          title: `Listed data source returned ${err.status}`,
          text: `While computing evidence for market ${m.address} ("${m.question}"), the data source ${err.url} returned HTTP ${err.status} at ${new Date().toISOString()}. Expected: the market's listed source stays readable until the evidence cutoff, or the market notes a fallback source.`,
          marketId: m.address,
        });
      }
      continue;
    }

    const gate = decide(
      {
        pYes: finding.pYes,
        odds: m.odds.yes,
        factKey: finding.factKey,
        value: finding.value,
        minChange: finding.minChange,
        hold: finding.hold,
        prior,
        entryState: entry,
        tier,
        now,
      },
      { minEdge: cfg.minEdge, minConviction: cfg.minConviction, maxPerMarket },
    );
    say(`  model P(Yes) ${(finding.pYes * 100).toFixed(1)}% vs market ${(m.odds.yes * 100).toFixed(1)}% → edge ${(gate.edge * 100).toFixed(1)} pts, side ${gate.side}`);
    if (!gate.submit) {
      say(`  hold: ${gate.reasons.join("; ")}`);
      log({ type: "skip", market: m.address, handler: h.handler.name, reason: `gate: ${gate.reasons.join("; ")}` });
      continue;
    }

    if (!opts.dry && left !== null && left > 0) await refreshBudget();
    if (!opts.dry && left !== null && left <= 0) {
      defer(m, h.handler.name, "Delphi's hourly submit limit is used up", hourEndsAt ? new Date(hourEndsAt.getTime() + 60_000) : null);
      continue;
    }

    const written = await writeNote(cfg, m, finding);
    if (written.why) log({ type: "note", message: `writer fell back to template on ${m.address}: ${written.why}` });
    const bundle = {
      marketAddress: m.address,
      note: written.note,
      links: [finding.sources[0].url],
      files: [{ name: finding.csvName, type: "text/csv", content: finding.csv }],
    };

    if (opts.dry) {
      say(`  WOULD SUBMIT (${written.by} note, ${written.note.length} chars, link ${bundle.links[0]}, file ${finding.csvName}):`);
      say(indent(written.note));
      log({ type: "submission", market: m.address, handler: h.handler.name, side: gate.side, pYes: finding.pYes, odds: m.odds.yes, factKey: finding.factKey, value: finding.value ?? null, id: null, status: "dry", dry: true });
      continue;
    }

    const tries429 = events.filter((e) => e.type === "skip" && e.http429 && e.market === m.address && e.factKey === finding.factKey).length;
    if (tries429 >= MAX_429_TRIES) {
      say(`  hold: Delphi answered 429 to this fact ${tries429} times; leaving it until the fact changes`);
      log({ type: "skip", market: m.address, handler: h.handler.name, reason: `gate: ${tries429} 429s on ${finding.factKey}` });
      log({ type: "note", message: `gave up on ${m.address} ${finding.factKey} after ${tries429} 429 answers` });
      continue;
    }
    try {
      const r = await client!.submit(bundle, DelphiClient.idempotencyKey(m.address, finding.factKey, tries429));
      if (left !== null) left--;
      result.submitted++;
      const status = r.data.status;
      say(`  submitted: ${r.data.id} (${status}${r.data.code ? `, ${r.data.code}` : ""})`);
      log({ type: "submission", market: m.address, handler: h.handler.name, side: gate.side, pYes: finding.pYes, odds: m.odds.yes, factKey: finding.factKey, value: finding.value ?? null, id: r.data.id, status, code: r.data.code, dry: false });
      if (status === "rejected") {
        queueFeedback({
          key: `rejected:${r.data.id}`,
          area: "api",
          title: `Submission rejected before judging: ${r.data.code ?? "no code"}`,
          text: `Submission ${r.data.id} on market ${m.address} came back 200 rejected with code "${r.data.code ?? ""}" and message "${r.data.message ?? ""}" (request ${r.requestId}). It held a computed note, one link to the primary record and a CSV of the rows. Expected: a judged verdict, or a message that says which part of the bundle failed the check.`,
          marketId: m.address,
          submissionId: r.data.id,
        });
      }
    } catch (err) {
      if (err instanceof DelphiError && err.status === 429 && err.code !== "cap_reached") {
        // Not an error for us: wait and try again. Only the account's hourly limit stops the rest of
        // the pass; any other 429 (call rate, file bytes, ...) waits for this market alone.
        const accountWide = err.code === "rate_limited" && (err.limit === null || err.limit === "hourly");
        const wait = (err.retryAfterSeconds ?? 0) * 1000;
        const at = wait > 0 ? new Date(Date.now() + wait + 5_000) : accountWide && hourEndsAt ? new Date(hourEndsAt.getTime() + 60_000) : null;
        defer(m, h.handler.name, `Delphi said ${err.code}${err.limit ? ` (${err.limit})` : ""}`, at, { factKey: finding.factKey, http429: true });
        if (accountWide) left = 0;
        continue;
      }
      report(err, m);
      if (err instanceof DelphiError && (err.code === "terms_not_accepted" || err.status === 401)) break;
    }
  }
  return result;
}

interface Preflight {
  ok: boolean;
  tier: string | null;
  left: number | null;
  hourEndsAt: Date | null;
  perMarket: number | null;
}

async function preflight(client: DelphiClient): Promise<Preflight> {
  const none = { left: null, hourEndsAt: null, perMarket: null };
  try {
    const terms = await client.terms();
    if (!terms.acceptedAt) {
      say(`Delphi terms ${terms.version} are not accepted on this account yet. Read and accept them yourself: ${terms.url}`);
      return { ok: false, tier: null, ...none };
    }
    const limits = await client.limits();
    const tier = limits.standing?.tier ?? null;
    const left = typeof limits.submitsLeftThisHour === "number" ? limits.submitsLeftThisHour : null;
    const hourEndsAt = limits.hourEndsAt && !Number.isNaN(Date.parse(limits.hourEndsAt)) ? new Date(limits.hourEndsAt) : null;
    const perMarket = typeof limits.standing?.submissionsPerMarket === "number" ? limits.standing.submissionsPerMarket : null;
    const missing = (["submitsLeftThisHour", "hourEndsAt"] as const).filter((k) => limits[k] === undefined || limits[k] === null);
    if (missing.length) {
      say(`Note: Delphi's /limits answer has no ${missing.join(" or ")}; the hourly limit is enforced by Delphi's 429s alone this pass.`);
      log({ type: "note", message: `limits response missing ${missing.join(", ")}` });
      queueFeedback({
        key: `limits-missing:${missing.join(",")}`,
        area: "api",
        title: `GET /v1/limits answered without ${missing.join(" or ")}`,
        text: `At ${new Date().toISOString()} GET /v1/limits returned no ${missing.join(" or ")}. Expected: both fields on every answer, as the docs describe, so an agent can pace itself instead of learning the limit from 429s.`,
      });
    }
    say(`Account tier: ${tier ?? "unknown"} (${perMarket ?? "?"} per market; ${left ?? "?"} of ${limits.submitsPerHour ?? "?"} submits left this hour).`);
    if (tier && /restricted|blocked/i.test(tier)) {
      say(`Stopping: the account is ${tier} (${(limits.standing.restrictedReasons ?? []).join(", ")}).`);
      return { ok: false, tier, ...none };
    }
    return { ok: true, tier, left, hourEndsAt, perMarket };
  } catch (err) {
    report(err);
    return { ok: false, tier: null, ...none };
  }
}

/**
 * Our own live submissions on a market. Ones a later result says were rejected or duplicates stay in,
 * marked, so the same fact is not sent again; the gates leave them out of the per-market count and spacing.
 */
export function priorFromLog(events: ReturnType<typeof readLog>, market: string): PriorSubmission[] {
  const results = latestResults(events);
  return liveSubmissions(events)
    .filter((s) => s.market === market)
    .map((s) => {
      const r = results.get(s.id!);
      const rejected = s.status === "rejected" || r?.status === "rejected";
      const duplicate = /^duplicate$/i.test(r?.verdict ?? "");
      return { side: s.side, factKey: s.factKey, value: s.value ?? null, at: s.ts, id: s.id, ...(rejected ? { rejected } : {}), ...(duplicate ? { duplicate } : {}) };
    }) as (PriorSubmission & { id: string | null })[];
}

/** Marks what the API says was rejected, and adds submissions it knows about that our log does not (e.g. sent by another agent). */
function mergePrior(fromLog: PriorSubmission[], api: { id: string; createdAt?: string; status: string }[]): PriorSubmission[] {
  const rejected = new Set(api.filter((s) => s.status === "rejected").map((s) => s.id));
  fromLog = fromLog.map((p) => (rejected.has((p as PriorSubmission & { id?: string }).id ?? "") ? { ...p, rejected: true } : p));
  const known = new Set(fromLog.map((p) => (p as PriorSubmission & { id?: string }).id));
  const extra = api
    .filter((s) => !known.has(s.id) && s.status !== "rejected")
    .map((s) => ({ side: null, factKey: null, at: s.createdAt ?? new Date(0).toISOString() }));
  return [...fromLog, ...extra];
}

function report(err: unknown, m?: Market): void {
  if (err instanceof DelphiError) {
    say(`  Delphi error: ${err.message}`);
    if (err.code === "terms_not_accepted" && err.terms) say(`  Accept the terms yourself at ${err.terms.url}`);
    if (err.status === 401) say("  Check DELPHI_API_ACCESS_KEY in .env (Mainnet key, same sign-in as the Delphi account).");
    if (err.status >= 500 || err.code === "http_error" || err.code === "forbidden_html") {
      queueFeedback({
        key: `api:${err.route}:${err.status}:${err.code}`,
        area: "api",
        title: `${err.route} answered ${err.status} ${err.code}`,
        text: `Calling ${err.route}${m ? ` for market ${m.address}` : ""} at ${new Date().toISOString()} returned HTTP ${err.status} with code "${err.code}": ${err.message.slice(0, 600)}. Request id: ${err.requestId ?? "none"}. Expected: a documented error code with a message that says what to change.`,
        ...(m ? { marketId: m.address } : {}),
      });
    }
  } else {
    say(`  error: ${String(err).slice(0, 300)}`);
  }
}

function indent(s: string): string {
  return s
    .split("\n")
    .map((l) => `    | ${l}`)
    .join("\n");
}
