import { log } from "./log.ts";

export const USER_AGENT = "firsthand/0.1 (Delphi evidence agent)";

export class HttpError extends Error {
  constructor(
    public url: string,
    public status: number,
    public body: string,
  ) {
    super(`HTTP ${status} from ${url}: ${body.slice(0, 200)}`);
  }
}

interface GetOptions {
  headers?: Record<string, string>;
  timeoutMs?: number;
  /** For the few read-only APIs that take their query as a POST body (e.g. Statistics Canada WDS). */
  method?: "GET" | "POST";
  body?: string;
}

/** GET a public source. One retry on network errors and 5xx. Logs status and latency. */
export async function fetchText(url: string, opts: GetOptions = {}): Promise<string> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    const t0 = Date.now();
    try {
      const res = await fetch(url, {
        method: opts.method ?? "GET",
        body: opts.body,
        headers: { "User-Agent": USER_AGENT, ...opts.headers },
        signal: AbortSignal.timeout(opts.timeoutMs ?? 20_000),
      });
      const body = await res.text();
      log({ type: "source", url, status: res.status, ms: Date.now() - t0 });
      if (res.ok) return body;
      lastErr = new HttpError(url, res.status, body);
      if (res.status < 500) break;
    } catch (err) {
      lastErr = err;
      log({ type: "source", url, status: 0, ms: Date.now() - t0, error: String(err) });
    }
    if (attempt === 0) await sleep(1500);
  }
  throw lastErr;
}

export async function fetchJson<T>(url: string, opts: GetOptions = {}): Promise<T> {
  const text = await fetchText(url, { ...opts, headers: { Accept: "application/json", ...opts.headers } });
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`Not JSON from ${url}: ${text.slice(0, 120)}`);
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
