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

type Verifiers = {
  OBSERVATION_RECEIPT_TOKEN_SHA256?: string;
  CANDIDATE_RELAY_TOKEN_SHA256?: string;
  OBSERVATION_RECEIPT_TOKEN_SHA256_DEC03?: string;
  CANDIDATE_RELAY_TOKEN_SHA256_DEC03?: string;
};

export function windowVerifier(
  start: SearchWindowStart,
  role: "receipt" | "candidate",
  env: Verifiers,
) {
  const legacyReceipt = env.OBSERVATION_RECEIPT_TOKEN_SHA256;
  const legacyCandidate = env.CANDIDATE_RELAY_TOKEN_SHA256;
  if (start === FIRST_SEARCH_WINDOW)
    return role === "receipt" ? legacyReceipt : legacyCandidate;
  const receipt = env.OBSERVATION_RECEIPT_TOKEN_SHA256_DEC03;
  const candidate = env.CANDIDATE_RELAY_TOKEN_SHA256_DEC03;
  const verifier = role === "receipt" ? receipt : candidate;
  if (
    receipt === candidate ||
    verifier === legacyReceipt ||
    verifier === legacyCandidate
  )
    return undefined;
  return verifier;
}
