import { describeConfig, loadConfig } from "./config.ts";
import { DelphiClient, DelphiError } from "./delphi.ts";
import { readQueue, sendQueued } from "./feedback.ts";
import { findHandler } from "./handlers/index.ts";
import { sleep } from "./http.ts";
import { latestResults, liveSubmissions, log, readLog } from "./log.ts";
import { byCutoff, fetchMarkets, triageReason } from "./markets.ts";
import { noteSeenMarkets } from "./state.ts";
import { runOnce } from "./run.ts";

const args = process.argv.slice(2);
const cmd = args[0] ?? "run";
const flag = (name: string) => args.includes(`--${name}`);
const opt = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

async function main(): Promise<void> {
  const cfg = loadConfig();
  switch (cmd) {
    case "run":
      console.log(describeConfig(cfg));
      await runOnce(cfg, { dry: flag("dry"), only: opt("only") });
      return;

    case "watch": {
      const minutes = Number(opt("every") ?? 60);
      for (;;) {
        console.log(`\n=== ${new Date().toISOString()} ===`);
        let waitMs = minutes * 60_000;
        try {
          const r = await runOnce(cfg, { dry: flag("dry"), only: opt("only") });
          if (cfg.apiKey) await pollResults(cfg, 0);
          // Something passed the gates but waited for Delphi's hourly limit: come back when the hour resets.
          if (r.nextPassAt) {
            waitMs = Math.min(waitMs, Math.max(60_000, r.nextPassAt.getTime() - Date.now()));
            console.log(`${r.deferred} submission(s) waiting for the hourly limit; next pass at ${new Date(Date.now() + waitMs).toISOString()}.`);
          }
        } catch (err) {
          console.error(String(err));
        }
        await sleep(waitMs);
      }
    }

    case "markets": {
      const now = new Date();
      const markets = (await fetchMarkets(cfg.marketsUrl)).sort(byCutoff);
      const fresh = noteSeenMarkets(markets.map((m) => m.address), { save: false });
      const newUnhandled: string[] = [];
      for (const m of markets) {
        const h = findHandler(m);
        const why = triageReason(m, { now }) ?? "ok";
        const isNew = fresh?.has(m.address) ?? false;
        if (isNew && !h && (why === "ok" || why === "odds_out_of_band")) newUnhandled.push(`  ${m.evidenceCutoffAt}  ${m.question}`);
        if (!h && !flag("all")) continue;
        console.log(`${isNew ? "NEW " : "    "}${h ? h.handler.name.padEnd(12) : "-".padEnd(12)} ${why.padEnd(17)} ${(m.odds.yes * 100).toFixed(0).padStart(3)}%  cutoff ${m.evidenceCutoffAt}  ${m.question}`);
      }
      if (!flag("all")) console.log(`\n(${markets.length} markets in total; --all lists every one)`);
      if (fresh === null) console.log("No seen list yet; the watch records one on its next pass, and new markets are flagged after that.");
      else if (newUnhandled.length) console.log(`\n${newUnhandled.length} new open market(s) with no handler that the watch has not seen yet:\n${newUnhandled.join("\n")}`);
      else console.log("No new open markets without a handler since the watch's last pass.");
      return;
    }

    case "check": {
      console.log(describeConfig(cfg));
      const client = new DelphiClient(cfg);
      const terms = await client.terms();
      console.log(`Terms ${terms.version}: ${terms.acceptedAt ? `accepted ${terms.acceptedAt}` : `NOT accepted. Read and accept them yourself: ${terms.url}`}`);
      const limits = await client.limits();
      console.log("Limits:", JSON.stringify(limits, null, 2));
      return;
    }

    case "results":
      await pollResults(cfg, Number(opt("minutes") ?? 0));
      return;

    case "report":
      report();
      return;

    case "feedback": {
      if (flag("send")) {
        const r = await sendQueued(cfg, Number(opt("max") ?? 5));
        console.log(`Sent ${r.sent}.`);
        for (const e of r.errors) console.log(`  ${e}`);
      }
      for (const q of readQueue()) console.log(`${q.sentAt ? "sent  " : "queued"} [${q.area}] ${q.title}`);
      return;
    }

    default:
      console.log("Commands: run [--dry] [--only <market|handler>], watch [--every 60], markets [--all], check, results [--minutes N], report, feedback [--send] [--max 5]");
  }
}

/** Reads the result of every live submission that is not final yet. */
async function pollResults(cfg: ReturnType<typeof loadConfig>, minutes: number): Promise<void> {
  const client = new DelphiClient(cfg);
  const deadline = Date.now() + minutes * 60_000;
  for (;;) {
    const events = readLog();
    const results = latestResults(events);
    const pending = liveSubmissions(events).filter((s) => {
      const r = results.get(s.id!);
      return !r || ["queued", "judging"].includes(r.status) || (r.status === "judged" && r.bountyState === "held");
    });
    for (const s of pending) {
      try {
        const { data } = await client.submission(s.id!);
        const line = data.markets.find((l) => l.marketAddress.toLowerCase() === s.market.toLowerCase()) ?? data.markets[0];
        log({
          type: "result",
          id: s.id!,
          market: s.market,
          status: data.status,
          verdict: line?.verdict,
          reason: line?.reason,
          amount: line?.bounty?.amount,
          bountyState: line?.bounty?.state,
          zeroPayReason: line?.zeroPayReason,
        });
        const extra = [
          line?.zeroPayReason ? `zero pay: ${line.zeroPayReason}` : "",
          line?.settlementUpTo ? `settlement up to ${line.settlementUpTo}` : "",
        ].filter(Boolean);
        console.log(
          `${s.id} ${data.status} ${line?.verdict ?? ""} ${line?.bounty ? `${Number(line.bounty.amount) / 1e6} USDC.e (${line.bounty.state})` : ""} ${line?.reason ?? ""}${extra.length ? ` [${extra.join("; ")}]` : ""}`,
        );
      } catch (err) {
        console.log(`${s.id}: ${err instanceof DelphiError ? err.message : String(err)}`);
      }
    }
    if (pending.length === 0 || Date.now() >= deadline) {
      if (pending.length === 0) console.log("No submissions waiting for a result.");
      return;
    }
    await sleep(60_000);
  }
}

function report(): void {
  const events = readLog();
  const subs = liveSubmissions(events);
  const results = latestResults(events);
  const by = new Map<string, { sent: number; accepted: number; usdc: number; verdicts: Record<string, number> }>();
  for (const s of subs) {
    const row = by.get(s.handler) ?? { sent: 0, accepted: 0, usdc: 0, verdicts: {} };
    row.sent++;
    const r = results.get(s.id!);
    const v = r?.verdict ?? r?.status ?? "pending";
    row.verdicts[v] = (row.verdicts[v] ?? 0) + 1;
    if (/^accepted$/i.test(v)) row.accepted++;
    if (r?.amount) row.usdc += Number(r.amount) / 1e6;
    by.set(s.handler, row);
  }
  if (by.size === 0) return void console.log("No live submissions logged yet.");
  for (const [h, r] of by) {
    console.log(`${h.padEnd(14)} sent ${r.sent}  accepted ${r.accepted}  ${r.usdc.toFixed(2)} USDC.e  ${JSON.stringify(r.verdicts)}`);
  }
  console.log("");
  for (const s of subs) {
    const r = results.get(s.id!);
    const pay = r?.amount !== undefined ? `${Number(r.amount) / 1e6} USDC.e (${r.bountyState ?? "?"})` : "";
    console.log(`${s.ts.slice(0, 16)}  ${s.handler.padEnd(13)} ${(r?.verdict ?? r?.status ?? "pending").padEnd(10)} ${pay}${r?.zeroPayReason ? `  zero pay: ${r.zeroPayReason}` : ""}  ${s.factKey}`);
  }
  const markets = new Set(subs.map((s) => s.market)).size;
  const judged = subs.filter((s) => results.get(s.id!)?.status === "judged");
  console.log(`\n${subs.length} submissions across ${markets} markets; ${judged.length} judged across ${new Set(judged.map((s) => s.market)).size} markets.`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
