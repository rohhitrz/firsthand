import { existsSync } from "node:fs";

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

let loaded = false;

/** Reads .env (if present) once, then builds the config. Never prints secrets. */
export function loadConfig(envFile = ".env"): Config {
  if (!loaded && existsSync(envFile)) {
    process.loadEnvFile(envFile);
    loaded = true;
  }
  const cfg: Config = {
    evidenceUrl: (str("DELPHI_EVIDENCE_URL") ?? "https://delphi.fyi/v1").replace(/\/+$/, ""),
    feedbackUrl: (str("DELPHI_FEEDBACK_URL") ?? "https://feedback.delphi.fyi").replace(/\/+$/, ""),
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
  };
}
