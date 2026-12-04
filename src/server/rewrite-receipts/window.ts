import { searchWindowVerifier } from "../search-window-verifier";
import { z } from "zod/v4";
import {
  SEARCH_WINDOWS,
  type SearchWindowStart,
} from "~/lib/search-observation-period";

export const HOUR = 3_600_000;
export const windowStartSchema = z.literal(SEARCH_WINDOWS);

export function receiptWindow(start: SearchWindowStart) {
  const end = start + 48 * HOUR;
  return {
    start,
    end,
    writeEnd: end + 72 * HOUR,
    auditEnd: start + 9 * 24 * HOUR,
    receiptPrefix: "/api/internal/rewrite/receipts/v1/" + start + "/",
    blobPrefix: "rewrite-observations/v1/" + start + "/",
    statusKey: (key: string) =>
      "junkyard-index:rewrite:receipt:v1:" + start + ":" + key,
  };
}

export function windowVerifier(
  start: SearchWindowStart,
  role: "receipt" | "candidate",
  env: Partial<NodeJS.ProcessEnv> = process.env,
) {
  return searchWindowVerifier(start, role, env);
}
