import { sha256 } from "../native-archive/body.ts";
import type { NativeAttempt } from "../native-archive/contract.ts";
import type { TulsaDemand } from "./pairing.ts";

export const tulsaLogicalKey = (day: string, ordinal: number) =>
  sha256(JSON.stringify(["chasencars", "tulsa", day, ordinal]));

export function tulsaNativeAttempt(
  demand: typeof TulsaDemand.Type,
  runId: string,
  attemptId: string,
): NativeAttempt {
  return {
    day: demand.day,
    stack: "cloudflare",
    source: "chasencars",
    runId,
    attemptId,
    url: demand.url,
    method: "GET",
    requestBodySha256: sha256(""),
    localYards: ["tulsa"],
    logicalKeySha256: tulsaLogicalKey(demand.day, demand.ordinal),
  };
}
