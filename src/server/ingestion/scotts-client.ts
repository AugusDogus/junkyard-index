import {
  sharedProviderHostSlot,
  URG_LANE_REQUEST_RETRY,
} from "./shared-provider-host";
import { Data, Effect } from "effect";
import { readIPullUPullResponseText } from "./ipullupull-response-text";
import { BodyCheck } from "./provider-body";
import { ProviderChunkClock } from "./provider-chunk-clock";
import {
  fetchProviderResponse,
  withProviderDeadline,
} from "./provider-http-client";
import {
  SCOTTS_MAKES,
  SCOTTS_ROOT,
  scottsBrowsePath,
} from "./scotts-yard-metadata";

export class ScottsProviderError extends Data.TaggedError(
  "ScottsProviderError",
)<{
  operation: string;
  cause: unknown;
}> {
  override get message() {
    const detail =
      this.cause instanceof Error ? this.cause.message : String(this.cause);
    return `Scotts ${this.operation}: ${detail}. No advanced checkpoint was accepted; prior inventory is preserved. Inspect the native source and resume only from the last validated checkpoint.`;
  }
}

async function readScottsDocument(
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
      "Expected complete unredirected Scotts HTTP200 text/html, received " +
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
    "Scotts " + url,
    signal,
    2 * 1024 * 1024,
    BodyCheck.enforce("document"),
  );
}

/** One native page inside its URG host slot. The caller's own pacing gate
 * belongs outside the shared host turn, so it does not hold the lane. HTTP
 * 429, a 5xx and a 20 s timeout defer the chunk through the shared client
 * (`URG_LANE_REQUEST_RETRY`), so it keeps its validated pages. */
export function fetchScottsPage(url: string) {
  return Effect.suspend(() => {
    if (
      ![SCOTTS_ROOT, SCOTTS_MAKES].includes(url) &&
      !scottsBrowsePath(url, 1) &&
      !scottsBrowsePath(url, 2)
    )
      return Effect.fail(
        new Error("Destination is outside the finite Scotts browse graph"),
      );
    return Effect.gen(function* () {
      const response = yield* fetchProviderResponse({
        url,
        context: "Scotts " + url,
        redirect: "manual",
        headers: { "User-Agent": "Mozilla/5.0", Accept: "text/html" },
        retry: URG_LANE_REQUEST_RETRY,
      });
      let pending: Promise<string> | null = null;
      return yield* Effect.tryPromise({
        try: (interruption) => {
          pending = readScottsDocument(response, url, interruption);
          return pending;
        },
        catch: (cause) => cause,
      }).pipe(
        Effect.ensuring(
          Effect.promise(async () => {
            // The request effect owns its failure. Cleanup awaits body
            // release on interruption without replacing that original failure.
            if (pending)
              await pending.then(
                () => undefined,
                () => undefined,
              );
          }),
        ),
      );
    }).pipe(
      withProviderDeadline(
        "Scotts " + url,
        20_000,
        URG_LANE_REQUEST_RETRY.cooldown,
      ),
    );
  }).pipe(
    sharedProviderHostSlot(url),
    Effect.mapError((cause) =>
      ProviderChunkClock.isDeferral(cause)
        ? cause
        : new ScottsProviderError({ operation: url, cause }),
    ),
  );
}
