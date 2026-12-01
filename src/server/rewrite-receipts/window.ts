import { z } from "zod/v4";
import {
  FIRST_SEARCH_WINDOW,
  NEXT_SEARCH_WINDOW,
  type SearchWindowStart,
} from "~/lib/search-observation-period";

export const HOUR = 3_600_000;
export const windowStartSchema = z.literal([
  FIRST_SEARCH_WINDOW,
  NEXT_SEARCH_WINDOW,
]);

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
  const legacyReceipt = env.OBSERVATION_RECEIPT_TOKEN_SHA256;
  const legacyCandidate = env.CANDIDATE_RELAY_TOKEN_SHA256;
  if (start === FIRST_SEARCH_WINDOW)
    return role === "receipt" ? legacyReceipt : legacyCandidate;
  const receipt = env.OBSERVATION_RECEIPT_TOKEN_SHA256_DEC03;
  const candidate = env.CANDIDATE_RELAY_TOKEN_SHA256_DEC03;
  const verifier = role === "receipt" ? receipt : candidate;
  const otherRoles = [
    legacyReceipt,
    legacyCandidate,
    role === "receipt" ? candidate : receipt,
    env.BUYER_HOUR_EXPORT_TOKEN_SHA256,
    env.SSR_HOUR_EXPORT_TOKEN_SHA256,
    env.BUYER_HOUR_EXPORT_NEXT_TOKEN_SHA256,
    env.SSR_HOUR_EXPORT_NEXT_TOKEN_SHA256,
    env.BRISTOL_LOG_PROBE_TOKEN_SHA256,
  ];
  return otherRoles.includes(verifier) ? undefined : verifier;
}
