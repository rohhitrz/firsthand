import { existsSync, readFileSync } from "node:fs";

export interface Config {
  evidenceUrl: string;
  feedbackUrl: string;
  marketsUrl: string;
  apiKey: string | null;
  wallet: string | null;
  agentId: string;
  agentHarness: string;
  agentModel: string;
  anthropicKey: string | null;
  writerModel: string | null;
  githubToken: string | null;
  minEdge: number;
  minConviction: number;
  maxPerMarket: number;
  skipHandlers: string[];
}

function str(name: string): string | null {
  const v = process.env[name]?.trim();
  return v ? v : null;
}

function num(name: string, fallback: number): number {
  const v = str(name);
  if (v === null) return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`${name} must be a number, got "${v}"`);
  return n;
}

/**
 * The API key goes to these URLs, so an override must stay on https and a delphi.fyi host.
 * A typo or a planted .env line cannot send the key anywhere else.
 */
export function delphiUrl(name: string, value: string): string {
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    throw new Error(`${name} is not a URL: "${value}"`);
  }
  const host = u.hostname.toLowerCase();
  if (u.protocol !== "https:" || u.username || u.password || u.port || !(host === "delphi.fyi" || host.endsWith(".delphi.fyi"))) {
    throw new Error(`${name} must be an https URL on delphi.fyi, got "${value}"`);
  }
  return value.replace(/\/+$/, "");
}

/**
 * Plain KEY=VALUE reader for .env. Node's own loader differs across versions
 * (some let an empty `KEY=` line swallow the next line) and never fills a
 * variable the shell already holds, even an empty one. Here a value set in the
 * shell still wins, but an empty one is filled from the file.
 */
export function parseEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.replace(/^\uFEFF/, "").split(/\r?\n|\r/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2];
    const q = v[0];
    if ((q === '"' || q === "'" || q === "`") && v.length > 1 && v.endsWith(q)) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, "");
    out[m[1]] = v.trim();
  }
  return out;
}

/** Handlers that never send. Release markets go to whoever reads the page first, so they are off unless set to "none". */
function skipList(v: string | null): string[] {
  if (v === null) return ["releases"];
  if (/^none$/i.test(v)) return [];
  return v.split(/[\s,]+/).filter(Boolean);
}

let loaded = false;

/** Reads .env (if present) once, then builds the config. Never prints secrets. */
export function loadConfig(envFile = ".env"): Config {
  if (!loaded && existsSync(envFile)) {
    for (const [k, v] of Object.entries(parseEnv(readFileSync(envFile, "utf8")))) {
      if (!process.env[k]?.trim()) process.env[k] = v;
    }
    loaded = true;
  }
  const cfg: Config = {
    evidenceUrl: delphiUrl("DELPHI_EVIDENCE_URL", str("DELPHI_EVIDENCE_URL") ?? "https://delphi.fyi/v1"),
    feedbackUrl: delphiUrl("DELPHI_FEEDBACK_URL", str("DELPHI_FEEDBACK_URL") ?? "https://feedback.delphi.fyi"),
    marketsUrl: str("DELPHI_MARKETS_URL") ?? "https://competition.delphi.fyi/markets.json",
    apiKey: str("DELPHI_API_ACCESS_KEY"),
    wallet: str("DELPHI_WALLET_ADDRESS"),
    agentId: str("DELPHI_AGENT_ID") ?? "firsthand",
    agentHarness: str("DELPHI_AGENT_HARNESS") ?? "firsthand-node",
    agentModel: str("DELPHI_AGENT_MODEL") ?? str("FIRSTHAND_WRITER_MODEL") ?? "template",
    anthropicKey: str("ANTHROPIC_API_KEY"),
    writerModel: str("FIRSTHAND_WRITER_MODEL"),
    githubToken: str("GITHUB_TOKEN"),
    minEdge: num("FIRSTHAND_MIN_EDGE", 0.12),
    minConviction: num("FIRSTHAND_MIN_CONVICTION", 0.65),
    maxPerMarket: num("FIRSTHAND_MAX_PER_MARKET", 2),
    skipHandlers: skipList(str("FIRSTHAND_SKIP_HANDLERS")),
  };
  if (cfg.wallet && !/^0x[0-9a-fA-F]{40}$/.test(cfg.wallet)) {
    throw new Error("DELPHI_WALLET_ADDRESS must be 0x followed by 40 hex characters");
  }
  if (cfg.maxPerMarket < 1 || cfg.maxPerMarket > 3) {
    throw new Error("FIRSTHAND_MAX_PER_MARKET must be 1, 2 or 3");
  }
  return cfg;
}

/** Safe summary for logs: which settings are present, never their values. */
export function describeConfig(cfg: Config): Record<string, string> {
  return {
    evidenceUrl: cfg.evidenceUrl,
    apiKey: cfg.apiKey ? "set" : "missing",
    wallet: cfg.wallet ? `${cfg.wallet.slice(0, 6)}…${cfg.wallet.slice(-4)}` : "missing",
    agentId: cfg.agentId,
    writer: cfg.anthropicKey && cfg.writerModel ? cfg.writerModel : "template",
    gates: `edge>=${cfg.minEdge} conviction>=${cfg.minConviction} max/market=${cfg.maxPerMarket}`,
    skipped: cfg.skipHandlers.length ? cfg.skipHandlers.join(",") : "none",
  };
}
