import type { Market } from "../markets.ts";
import { esriGdp } from "./esri-gdp.ts";
import { f1Standings } from "./f1.ts";
import { ibgeIpca } from "./ibge-ipca.ts";
import { inegiInpc } from "./inegi-inpc.ts";
import { nwps } from "./nwps.ts";
import { nwsTemp } from "./nws-temp.ts";
import { openMeteo } from "./openmeteo.ts";
import { pegelonline } from "./pegelonline.ts";
import { releases } from "./releases.ts";
import { statcanLfs } from "./statcan-lfs.ts";
import { swpcKp } from "./swpc-kp.ts";
import { wikipedia } from "./wikipedia.ts";
import type { Handler } from "./types.ts";

/** Order matters only when two handlers could match; the first match wins. */
export const HANDLERS: Handler<any>[] = [nwsTemp, openMeteo, pegelonline, nwps, swpcKp, wikipedia, releases, statcanLfs, f1Standings, ibgeIpca, esriGdp, inegiInpc];

export function findHandler(m: Market): { handler: Handler<any>; params: unknown } | null {
  for (const handler of HANDLERS) {
    const params = handler.match(m);
    if (params) return { handler, params };
  }
  return null;
}
