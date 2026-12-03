import {
  SHARED_LANE_DEFERRAL_COOLDOWN,
  sharedProviderHostSlot,
} from "./shared-provider-host";
import { Data, Effect } from "effect";
import { fetchProviderBody } from "./provider-http-client";
import { ProviderChunkClock } from "./provider-chunk-clock";
import {
  IPULLUPULL_MAX_RESPONSE_BYTES,
  readIPullUPullResponseText,
} from "./ipullupull-response-text";
import { BodyCheck } from "./provider-body";
import {
  AVIATION_YARD,
  AVIATION_CONTACT,
  AVIATION_MAKES,
  AVIATION_PARTS,
  AVIATION_ROOT,
  aviationBrowsePath,
} from "./aviation-yard-metadata";

export class AviationProviderError extends Data.TaggedError(
  "AviationProviderError",
)<{ operation: string; cause: unknown }> {
  override get message() {
    const detail =
      this.cause instanceof Error ? this.cause.message : String(this.cause);
    return `Aviation ${this.operation}: ${detail}. No advanced checkpoint was accepted; prior inventory is preserved. Inspect the native source and resume only from the last validated checkpoint.`;
  }
}

/** One native page inside its URG host slot. The caller's own pacing gate
 * belongs outside the shared host turn, so it does not hold the lane. A
 * timeout or HTTP 429 defers through the shared client, so the chunk keeps
 * its validated pages and a later chunk retries this one, briefly: the run
 * keeps its lane while it waits. */
export function fetchAviationPage(url: string) {
  return Effect.gen(function* () {
    if (
      ![
        AVIATION_ROOT,
        AVIATION_CONTACT,
        AVIATION_PARTS,
        AVIATION_MAKES,
      ].includes(url) &&
      !aviationBrowsePath(url, 1) &&
      !aviationBrowsePath(url, 2)
    )
      return yield* Effect.fail(
        new Error("Destination is outside the finite Aviation browse graph"),
      );
    return yield* fetchProviderBody({
      url,
      receipt: true,
      yard: AVIATION_YARD.code,
      context: "Aviation " + url,
      method: "GET",
      redirect: "manual",
      retry: {
        timeoutMs: 20_000,
        retryLimit: 0,
        retryNetworkErrors: false,
        cooldown: SHARED_LANE_DEFERRAL_COOLDOWN,
      },
      onResponse: (response) => {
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
        )
          throw new Error(
            "Expected complete unredirected Aviation HTTP200 text/html, received " +
              response.status,
          );
      },
      read: (response, signal) =>
        readIPullUPullResponseText(
          response,
          "Aviation " + url,
          signal,
          IPULLUPULL_MAX_RESPONSE_BYTES,
          BodyCheck.enforce("document"),
        ),
    });
  }).pipe(
    sharedProviderHostSlot(url),
    Effect.mapError((cause) =>
      ProviderChunkClock.isDeferral(cause)
        ? cause
        : new AviationProviderError({ operation: url, cause }),
    ),
  );
}
