import {
  sharedProviderHostSlot,
  URG_LANE_REQUEST_RETRY,
} from "./shared-provider-host";
import { Data, Effect } from "effect";
import { readIPullUPullResponseText } from "./ipullupull-response-text";
import { BodyCheck } from "./provider-body";
import { ProviderChunkClock } from "./provider-chunk-clock";
import { fetchProviderBody } from "./provider-http-client";
import {
  CENTRAL_MAKES,
  CENTRAL_ROOT,
  CENTRAL_YARD,
  centralBrowsePath,
} from "./central-yard-metadata";

export class CentralProviderError extends Data.TaggedError(
  "CentralProviderError",
)<{
  operation: string;
  cause: unknown;
}> {
  override get message() {
    const detail =
      this.cause instanceof Error ? this.cause.message : String(this.cause);
    return `Central ${this.operation}: ${detail}. No advanced checkpoint was accepted; prior inventory is preserved. Inspect the native source and resume only from the last validated checkpoint.`;
  }
}

async function readCentralDocument(
  response: Response,
  url: string,
  signal: AbortSignal,
): Promise<string> {
  if (
    response.status !== 200 ||
    response.redirected ||
    response.headers.has("content-range") ||
    (response.url && response.url !== url) ||
    response.headers
      .get("content-type")
      ?.split(";")[0]
      ?.trim()
      .toLowerCase() !== "text/html"
  ) {
    const refusal = new Error(
      "Expected complete unredirected Central HTTP200 text/html, received " +
        response.status,
    );
    try {
      if (response.body) await response.body.cancel();
    } catch (cleanup) {
      throw new AggregateError(
        [refusal, cleanup],
        refusal.message +
          "; cancelling its unread response body also failed. Inspect both failures before resuming.",
      );
    }
    throw refusal;
  }
  return await readIPullUPullResponseText(
    response,
    "Central " + url,
    signal,
    2 * 1024 * 1024,
    BodyCheck.enforce("document"),
  );
}

/** One native page inside its URG host slot. The caller's own pacing gate
 * belongs outside the shared host turn, so it does not hold the lane. HTTP
 * 429, a 5xx and a 20 s timeout defer the chunk through the shared client
 * (`URG_LANE_REQUEST_RETRY`), so it keeps its validated pages. */
export function fetchCentralPage(url: string) {
  return Effect.suspend(() => {
    if (
      ![CENTRAL_ROOT, CENTRAL_MAKES].includes(url) &&
      !centralBrowsePath(url, 1) &&
      !centralBrowsePath(url, 2)
    )
      return Effect.fail(
        new Error("Destination is outside the finite Central browse graph"),
      );
    return fetchProviderBody({
      url,
      receipt: true,
      yard: CENTRAL_YARD.code,
      context: "Central " + url,
      redirect: "manual",
      headers: { "User-Agent": "Mozilla/5.0", Accept: "text/html" },
      retry: URG_LANE_REQUEST_RETRY,
      read: (response, signal) => readCentralDocument(response, url, signal),
    });
  }).pipe(
    sharedProviderHostSlot(url),
    Effect.mapError((cause) =>
      ProviderChunkClock.isDeferral(cause)
        ? cause
        : new CentralProviderError({ operation: url, cause }),
    ),
  );
}
