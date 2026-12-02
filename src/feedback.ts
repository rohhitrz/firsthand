import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { Config } from "./config.ts";
import { USER_AGENT } from "./http.ts";

/**
 * Feedback for Delphi (the $250 feedback bounties). Issues are queued automatically while the
 * agent runs; nothing is sent until `npm run feedback -- --send`. Max 20 per key per UTC day.
 */

const feedbackDir = (): string => process.env.FIRSTHAND_FEEDBACK_DIR ?? "feedback";
const QUEUE = () => `${feedbackDir()}/queue.jsonl`;

export type Area = "api" | "keys" | "markets" | "judging" | "rewards" | "docs" | "site" | "other";

export interface FeedbackItem {
  key: string; // dedupe key
  area: Area;
  title: string;
  text: string;
  marketId?: string;
  submissionId?: string;
  queuedAt: string;
  sentAt?: string;
  sentId?: string;
}

/** Every queued item; a half-written or hand-edited line is skipped, not fatal. */
export function readQueue(): FeedbackItem[] {
  if (!existsSync(QUEUE())) return [];
  const out: FeedbackItem[] = [];
  for (const l of readFileSync(QUEUE(), "utf8").split("\n")) {
    if (!l.trim()) continue;
    try {
      const item = JSON.parse(l) as FeedbackItem;
      if (item && typeof item.key === "string" && typeof item.title === "string") out.push(item);
    } catch {
      // skip a broken line
    }
  }
  return out;
}

const SEND_TIMEOUT_MS = 20_000;

/** Adds an item unless one with the same key is already queued. */
export function queueFeedback(item: Omit<FeedbackItem, "queuedAt">): boolean {
  if (readQueue().some((q) => q.key === item.key)) return false;
  if (!existsSync(feedbackDir())) mkdirSync(feedbackDir(), { recursive: true });
  const full: FeedbackItem = {
    ...item,
    title: item.title.slice(0, 120),
    text: item.text.slice(0, 4000),
    queuedAt: new Date().toISOString(),
  };
  appendFileSync(QUEUE(), JSON.stringify(full) + "\n");
  return true;
}

function rewrite(items: FeedbackItem[]): void {
  writeFileSync(QUEUE(), items.map((i) => JSON.stringify(i)).join("\n") + "\n");
}

export async function sendQueued(cfg: Config, max = 5): Promise<{ sent: number; errors: string[] }> {
  if (!cfg.apiKey || !cfg.wallet) throw new Error("DELPHI_API_ACCESS_KEY and DELPHI_WALLET_ADDRESS are needed to send feedback");
  const items = readQueue();
  const errors: string[] = [];
  let sent = 0;
  for (const item of items) {
    if (item.sentAt || sent >= max) continue;
    let res: Response;
    let body: string;
    try {
      res = await fetch(`${cfg.feedbackUrl}/v1/feedback`, {
        method: "POST",
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
        headers: {
          "x-api-key": cfg.apiKey,
          "Content-Type": "application/json",
          "User-Agent": USER_AGENT,
          "X-Agent-Id": cfg.agentId,
          "X-Agent-Harness": cfg.agentHarness,
        },
        body: JSON.stringify({
          wallet: cfg.wallet,
          area: item.area,
          title: item.title,
          text: item.text,
          ...(item.marketId ? { marketId: item.marketId } : {}),
          ...(item.submissionId ? { submissionId: item.submissionId } : {}),
        }),
      });
      body = await res.text();
    } catch (err) {
      errors.push(`${item.key}: ${String(err).slice(0, 200)}`);
      break; // network down or timed out; try the rest next time
    }
    if (res.status === 201) {
      let id: string | undefined;
      try {
        id = (JSON.parse(body) as { id?: string }).id;
      } catch {
        // sent, but the reply was not JSON; still mark it sent so it is not posted twice
      }
      item.sentAt = new Date().toISOString();
      item.sentId = id;
      sent++;
      rewrite(items); // record each send at once, so a crash later cannot cause a re-send
    } else {
      errors.push(`${item.key}: HTTP ${res.status} ${body.slice(0, 200)}`);
      if (res.status === 429 || res.status === 401 || res.status === 403) break;
    }
  }
  rewrite(items);
  return { sent, errors };
}
