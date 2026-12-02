import type { Market } from "../markets.ts";

export interface SourceRef {
  url: string;
  label: string;
  retrievedAt: string; // ISO
  publishedAt?: string | null; // ISO, when the source says
}

export interface Finding {
  /** Our probability that the market resolves Yes. */
  pYes: number;
  /** Plain-language dated facts, most important first. Numbers here are what the note may quote. */
  facts: string[];
  /** Which part of the resolution criteria the facts bear on. */
  criterion: string;
  /** Inputs, formula and result, as lines. */
  working: string[];
  sources: SourceRef[];
  /** CSV of the rows behind the working (header line first). */
  csv: string;
  csvName: string;
  /** Identifies the underlying fact (source + issue time) so we never send it twice. */
  factKey: string;
  /** The headline number (e.g. the forecast minimum in °F). A follow-up is sent only if it moved by minChange or more. */
  value?: number;
  minChange?: number;
  /** Set when the handler judges its own evidence too weak to send; the reason is logged. */
  hold?: string;
}

export interface Handler<P = unknown> {
  name: string;
  /** Returns parsed parameters if this handler can compute this market, else null. */
  match(market: Market): P | null;
  run(market: Market, params: P, now: Date): Promise<Finding>;
}

/**
 * Thrown when the source doesn't cover the market yet (e.g. the forecast grid ends before the
 * target day). Not a failure: the market is held quietly and tried again on the next pass.
 */
export class NotYet extends Error {
  override name = "NotYet";
}
