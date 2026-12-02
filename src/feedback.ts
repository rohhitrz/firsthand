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

export function readQueue(): FeedbackItem[] {
  if (!existsSync(QUEUE())) return [];
  return readFileSync(QUEUE(), "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as FeedbackItem);
}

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
    const res = await fetch(`${cfg.feedbackUrl}/v1/feedback`, {
      method: "POST",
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
    const body = await res.text();
    if (res.status === 201) {
      const j = JSON.parse(body) as { id: string };
      item.sentAt = new Date().toISOString();
      item.sentId = j.id;
      sent++;
    } else {
      errors.push(`${item.key}: HTTP ${res.status} ${body.slice(0, 200)}`);
      if (res.status === 429 || res.status === 401 || res.status === 403) break;
    }
  }
  rewrite(items);
  return { sent, errors };
}
