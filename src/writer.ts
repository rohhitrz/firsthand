import type { Config } from "./config.ts";
import type { Finding } from "./handlers/types.ts";
import type { Market } from "./markets.ts";

/**
 * Builds the note. The template is always built; when an LLM writer is configured it may
 * rewrite it for clarity, but its text is used only if every number in it already appears
 * in the facts and working (no invented figures) and it stays under the limit.
 */

const MAX_NOTE = 7500;

export function templateNote(f: Finding): string {
  const primary = f.sources[0];
  const lines = [
    ...f.facts,
    "",
    `Source: ${primary.label}, ${primary.publishedAt ? `published ${primary.publishedAt}, ` : ""}read ${primary.retrievedAt}: ${primary.url}`,
    "",
    `Bears on: ${f.criterion}`,
    "",
    "Working:",
    ...f.working.map((w) => `- ${w}`),
    "",
    `The rows behind this are in the attached CSV (${f.csvName}).`,
  ];
  return lines.join("\n").slice(0, MAX_NOTE);
}

/** Every number written in `text` (ignoring separators), normalized. */
export function numbersIn(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/-?\d[\d,]*(?:\.\d+)?/g)) {
    const n = Number(m[0].replace(/,/g, ""));
    if (Number.isFinite(n)) out.push(String(n));
  }
  return out;
}

const DIRECTION_WORDS = /\b(min|minimum|max|maximum|highest|lowest|above|below|under|over|higher|lower|less|more|greater|fewer|exceeds?|at least|at most|or higher|or lower|or above|or below)\b|[≥≤<>]/gi;

/** Comparison and min/max words in `text`, lowercased. */
export function directionWordsIn(text: string): Set<string> {
  return new Set([...text.matchAll(DIRECTION_WORDS)].map((m) => m[0].toLowerCase()));
}

/** True if the draft uses no comparison or min/max word the template does not use (a flipped "below" is a wrong note). */
export function directionIsGrounded(draft: string, template: string): boolean {
  const allowed = directionWordsIn(template);
  return [...directionWordsIn(draft)].every((w) => allowed.has(w));
}

/** True if the draft quotes no number that the template does not already contain. */
export function numbersAreGrounded(draft: string, template: string): boolean {
  const allowed = new Set(numbersIn(template));
  return numbersIn(draft).every((n) => allowed.has(n));
}

const SYSTEM = `You edit short evidence notes for a forecasting market. Rewrite the note you are given so it is clear and compact, in this order: the fact with its number and date; the source and its date; which part of the resolution criteria it bears on and in which direction; the working (inputs, formula, result). Rules: use only numbers, dates and URLs that appear in the input, copied exactly; do not add any new figure, claim or opinion; do not address any reader, judge or model; do not say what anyone should conclude; plain text, no markdown headings; under 2,500 characters. Output only the note.`;

export async function writeNote(cfg: Config, market: Market, f: Finding): Promise<{ note: string; by: "template" | "llm"; why?: string }> {
  const template = templateNote(f);
  if (!cfg.anthropicKey || !cfg.writerModel) return { note: template, by: "template" };
  try {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": cfg.anthropicKey,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: cfg.writerModel,
        max_tokens: 1500,
        system: SYSTEM,
        messages: [
          {
            role: "user",
            content: `Market question: ${market.question}\n\nResolution criteria:\n${market.resolutionCriteria}\n\nNote to rewrite:\n${template}`,
          },
        ],
      }),
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) return { note: template, by: "template", why: `writer HTTP ${res.status}` };
    const body = (await res.json()) as { stop_reason?: string; content?: { type: string; text?: string }[] };
    if (body.stop_reason === "refusal") return { note: template, by: "template", why: "writer refused" };
    const text = (body.content ?? [])
      .filter((c) => c.type === "text")
      .map((c) => c.text ?? "")
      .join("")
      .trim();
    if (!text) return { note: template, by: "template", why: "writer returned no text" };
    if (text.length > MAX_NOTE) return { note: template, by: "template", why: "writer note too long" };
    if (!numbersAreGrounded(text, template)) return { note: template, by: "template", why: "writer added a number" };
    if (!directionIsGrounded(text, template)) return { note: template, by: "template", why: "writer added a comparison or min/max word" };
    if (/\b(judge|forecaster|you should|conclude)\b/i.test(text)) return { note: template, by: "template", why: "writer addressed the reader" };
    return { note: text, by: "llm" };
  } catch (err) {
    return { note: template, by: "template", why: `writer error: ${String(err).slice(0, 120)}` };
  }
}
