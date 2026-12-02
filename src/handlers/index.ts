import type { Market } from "../markets.ts";
import { nwsTemp } from "./nws-temp.ts";
import type { Handler } from "./types.ts";

/** Order matters only when two handlers could match; the first match wins. */
export const HANDLERS: Handler<any>[] = [nwsTemp];

export function findHandler(m: Market): { handler: Handler<any>; params: unknown } | null {
  for (const handler of HANDLERS) {
    const params = handler.match(m);
    if (params) return { handler, params };
  }
  return null;
}
