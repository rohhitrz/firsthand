import { createHash, randomUUID } from "node:crypto";
import type { Config } from "./config.ts";
import { USER_AGENT } from "./http.ts";
import { log } from "./log.ts";

/** Delphi Evidence API client (plain fetch). Contract: GET https://delphi.fyi/v1/openapi.json. */

export class DelphiError extends Error {
  constructor(
    public route: string,
    public status: number,
    public code: string,
    message: string,
    public requestId: string | null,
    public retryable = false,
    public retryAfterSeconds: number | null = null,
    public limit: string | null = null,
    public field: string | null = null,
    public terms: { version: string; url: string } | null = null,
  ) {
    super(`${route} -> ${status} ${code}: ${message}${requestId ? ` (request ${requestId})` : ""}`);
  }
}

export interface Standing {
  tier: string;
  submissionsPerMarket: number;
  restrictedReasons?: string[];
  [k: string]: unknown;
}

export interface Limits {
  standing: Standing;
  submitsPerHour?: number;
  submitsLeftThisHour?: number;
  hourEndsAt?: string;
  [k: string]: unknown;
}

export interface EntryState {
  canSubmit: boolean;
  reason?: string;
  remainingOnMarket: number;
  judgementPotRemainingBaseUnits?: string;
  standing?: Standing;
  rateLimit?: { resetAt: string; limit?: string | null };
}

export interface Terms {
  version: string;
  url: string;
  acceptedAt: string | null;
}

export interface SubmissionMarketLine {
  marketAddress: string;
  status: string;
  verdict?: string;
  reason?: string;
  bounty?: { amount: string; state: string };
  zeroPayReason?: string;
  settlementUpTo?: string;
}

export interface Submission {
  id: string;
  status: string;
  code?: string;
  message?: string;
  createdAt?: string;
  agentId?: string;
  note?: string;
  links?: string[];
  markets: SubmissionMarketLine[];
  canRetry?: boolean;
}

export interface Bundle {
  marketAddress: string;
  note: string;
  links: string[];
  files: { name: string; type: string; content: string }[];
}

export class DelphiClient {
  constructor(private cfg: Config) {
    if (!cfg.apiKey) throw new Error("DELPHI_API_ACCESS_KEY is not set");
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      Authorization: `Bearer ${this.cfg.apiKey}`,
      "User-Agent": USER_AGENT,
      "X-Agent-Id": this.cfg.agentId,
      "X-Agent-Harness": this.cfg.agentHarness,
      "X-Agent-Model": this.cfg.agentModel.slice(0, 64),
      Accept: "application/json",
      ...extra,
    };
  }

  private async call<T>(method: string, path: string, init: { body?: BodyInit; headers?: Record<string, string> } = {}): Promise<{ data: T; status: number; requestId: string | null; retryAfter: number | null }> {
    const route = `${method} ${path.split("?")[0].replace(/0x[0-9a-fA-F]{40}/, "{market}")}`;
    const t0 = Date.now();
    let res: Response;
    try {
      res = await fetch(this.cfg.evidenceUrl + path, {
        method,
        headers: this.headers(init.headers),
        body: init.body,
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      log({ type: "api", route, status: 0, ms: Date.now() - t0, error: String(err) });
      throw new DelphiError(route, 0, "network_error", String(err), null, true);
    }
    const requestId = res.headers.get("x-request-id");
    const retryAfter = res.headers.get("retry-after") ? Number(res.headers.get("retry-after")) : null;
    const text = await res.text();
    let body: any = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    if (!res.ok) {
      const e = body?.error;
      log({ type: "api", route, status: res.status, requestId: requestId ?? body?.requestId, ms: Date.now() - t0, error: e ?? text.slice(0, 300) });
      throw new DelphiError(
        route,
        res.status,
        e?.code ?? (res.status === 403 ? "forbidden_html" : "http_error"),
        e?.message ?? text.slice(0, 200),
        requestId ?? body?.requestId ?? null,
        e?.retryable ?? res.status >= 500,
        e?.retryAfterSeconds ?? retryAfter,
        e?.limit ?? null,
        e?.field ?? null,
        e?.terms ?? body?.terms ?? null,
      );
    }
    log({ type: "api", route, status: res.status, requestId, ms: Date.now() - t0 });
    return { data: body as T, status: res.status, requestId, retryAfter };
  }

  async terms(): Promise<Terms> {
    return (await this.call<Terms>("GET", "/terms")).data;
  }

  async limits(): Promise<Limits> {
    return (await this.call<Limits>("GET", "/limits")).data;
  }

  async entryState(market: string): Promise<EntryState> {
    return (await this.call<EntryState>("GET", `/markets/${market}/entry-state`)).data;
  }

  /** All of this account's submissions on one market (follows nextCursor). */
  async listSubmissions(market: string): Promise<Submission[]> {
    const out: Submission[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 10; page++) {
      const q = new URLSearchParams({ market, limit: "50" });
      if (cursor) q.set("cursor", cursor);
      const { data } = await this.call<{ items?: Submission[]; submissions?: Submission[]; nextCursor?: string | null }>("GET", `/submissions?${q}`);
      out.push(...(data.items ?? data.submissions ?? []));
      cursor = data.nextCursor ?? null;
      if (!cursor) break;
    }
    return out;
  }

  async submission(id: string): Promise<{ data: Submission; retryAfter: number | null }> {
    const r = await this.call<Submission>("GET", `/submissions/${encodeURIComponent(id)}`);
    return { data: r.data, retryAfter: r.retryAfter };
  }

  /**
   * A stable Idempotency-Key for one fact on one market. If a run dies after the POST but before
   * the log line, the next run (even with a rewritten note) sends the same key, and Delphi returns
   * the first submission instead of making a second one.
   */
  static idempotencyKey(marketAddress: string, factKey: string, retryAfter429 = 0): string {
    // After a 429 the next try uses a new key (attempt n), in case Delphi stored the 429 under the
    // old one. n comes from the log, so a crash after a successful retry still repeats its key.
    const tail = retryAfter429 > 0 ? `\n429-retry:${retryAfter429}` : "";
    return createHash("sha256").update(`${marketAddress.toLowerCase()}\n${factKey}${tail}`).digest("hex");
  }

  /** POST /submissions. Returns the queued or rejected submission. Never retried automatically. */
  async submit(b: Bundle, idempotencyKey: string = randomUUID()): Promise<{ data: Submission; status: number; requestId: string | null }> {
    const items = (b.note ? 1 : 0) + b.links.length + b.files.length;
    if (items > 3) throw new Error(`A submission holds at most 3 items, got ${items}`);
    if (b.note.length > 8000) throw new Error(`Note is ${b.note.length} characters, the limit is 8000`);
    const form = new FormData();
    form.append("marketAddress", b.marketAddress);
    if (b.note) form.append("note", b.note);
    for (const l of b.links) form.append("links[]", l);
    for (const f of b.files) form.append("files", new Blob([f.content], { type: f.type }), f.name);
    const r = await this.call<Submission>("POST", "/submissions", { body: form, headers: { "Idempotency-Key": idempotencyKey } });
    return { data: r.data, status: r.status, requestId: r.requestId };
  }
}
