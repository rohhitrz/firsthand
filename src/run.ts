import type { Config } from "./config.ts";
import { DelphiClient, DelphiError, type EntryState } from "./delphi.ts";
import { queueFeedback } from "./feedback.ts";
import { decide, type PriorSubmission } from "./gates.ts";
import { findHandler } from "./handlers/index.ts";
import { HttpError } from "./http.ts";
import { liveSubmissions, log, readLog } from "./log.ts";
import { byCutoff, fetchMarkets, triageReason, type Market } from "./markets.ts";
import { writeNote } from "./writer.ts";

export interface RunOptions {
  dry: boolean;
  only?: string; // market address or handler name
  now?: Date;
}

const say = (s: string) => console.log(s);

/** One pass: read markets, compute, gate, write and (unless dry) submit. */
export async function runOnce(cfg: Config, opts: RunOptions): Promise<void> {
  const now = opts.now ?? new Date();
  const client = cfg.apiKey ? new DelphiClient(cfg) : null;
  if (!opts.dry && !client) throw new Error("A live run needs DELPHI_API_ACCESS_KEY in .env. Use `npm run dry` to try it without keys.");

  let tier: string | null = null;
  if (client) {
    const ok = await preflight(client);
    if (!ok.ok && !opts.dry) return;
    tier = ok.tier;
  }

  const markets = (await fetchMarkets(cfg.marketsUrl)).sort(byCutoff);
  const candidates: { m: Market; handler: ReturnType<typeof findHandler> }[] = [];
  for (const m of markets) {
    const h = findHandler(m);
    if (!h) continue;
    if (opts.only && opts.only !== m.address && opts.only !== h.handler.name) continue;
    const why = triageReason(m, { now });
    if (why) {
      log({ type: "skip", market: m.address, handler: h.handler.name, reason: why });
      continue;
    }
    candidates.push({ m, handler: h });
  }
  say(`${markets.length} markets, ${candidates.length} open with a handler.${opts.dry ? " Dry run: nothing is sent." : ""}`);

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
      { minEdge: cfg.minEdge, minConviction: cfg.minConviction, maxPerMarket: cfg.maxPerMarket },
    );
    say(`  model P(Yes) ${(finding.pYes * 100).toFixed(1)}% vs market ${(m.odds.yes * 100).toFixed(1)}% → edge ${(gate.edge * 100).toFixed(1)} pts, side ${gate.side}`);
    if (!gate.submit) {
      say(`  hold: ${gate.reasons.join("; ")}`);
      log({ type: "skip", market: m.address, handler: h.handler.name, reason: `gate: ${gate.reasons.join("; ")}` });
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

    try {
      const r = await client!.submit(bundle, DelphiClient.idempotencyKey(m.address, finding.factKey));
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
      report(err, m);
      if (err instanceof DelphiError && (err.code === "rate_limited" || err.code === "terms_not_accepted" || err.status === 401)) break;
    }
  }
}

async function preflight(client: DelphiClient): Promise<{ ok: boolean; tier: string | null }> {
  try {
    const terms = await client.terms();
    if (!terms.acceptedAt) {
      say(`Delphi terms ${terms.version} are not accepted on this account yet. Read and accept them yourself: ${terms.url}`);
      return { ok: false, tier: null };
    }
    const limits = await client.limits();
    const tier = limits.standing?.tier ?? null;
    say(`Account tier: ${tier ?? "unknown"} (${limits.standing?.submissionsPerMarket ?? "?"} per market).`);
    if (tier && /restricted|blocked/i.test(tier)) {
      say(`Stopping: the account is ${tier} (${(limits.standing.restrictedReasons ?? []).join(", ")}).`);
      return { ok: false, tier };
    }
    return { ok: true, tier };
  } catch (err) {
    report(err);
    return { ok: false, tier: null };
  }
}

function priorFromLog(events: ReturnType<typeof readLog>, market: string): PriorSubmission[] {
  return liveSubmissions(events)
    .filter((s) => s.market === market && s.status !== "rejected")
    .map((s) => ({ side: s.side, factKey: s.factKey, value: s.value ?? null, at: s.ts, id: s.id }) as PriorSubmission & { id: string | null });
}

/** Adds submissions the API knows about that our log does not (e.g. sent by another agent). */
function mergePrior(fromLog: PriorSubmission[], api: { id: string; createdAt?: string; status: string }[]): PriorSubmission[] {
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
