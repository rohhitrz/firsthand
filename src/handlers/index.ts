import type { Market } from "../markets.ts";
import { nwps } from "./nwps.ts";
import { nwsTemp } from "./nws-temp.ts";
import { pegelonline } from "./pegelonline.ts";
import { releases } from "./releases.ts";
import type { Handler } from "./types.ts";

/** Order matters only when two handlers could match; the first match wins. */
export const HANDLERS: Handler<any>[] = [nwsTemp, pegelonline, nwps, releases];

export function findHandler(m: Market): { handler: Handler<any>; params: unknown } | null {
  for (const handler of HANDLERS) {
    const params = handler.match(m);
    if (params) return { handler, params };
  }
  return null;
}
