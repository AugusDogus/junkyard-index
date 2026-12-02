import {
  sharedProviderHostSlot,
  URG_LANE_REQUEST_RETRY,
} from "./shared-provider-host";
import { Effect } from "effect";
import { readIPullUPullResponseText } from "./ipullupull-response-text";
import { BodyCheck } from "./provider-body";
import { ProviderChunkClock } from "./provider-chunk-clock";
import {
  fetchProviderResponse,
  withProviderDeadline,
  type ProviderRequestGate,
} from "./provider-http-client";
import { jimsimportControlPath } from "./jimsimport-parser";
import {
  JIMSIMPORT_CATALOG,
  JIMSIMPORT_OWNER,
  JIMSIMPORT_MAX_BYTES,
} from "./jimsimport-yard-metadata";

export class JimsimportProviderError extends Error {
  readonly tag = "JimsimportProviderError";
  constructor(
    readonly operation: string,
    cause: unknown,
  ) {
    super(
      `Jim's Import ${operation}: ${cause instanceof Error ? cause.message : String(cause)}. Prior inventory is preserved; inspect the native evidence and resume from the last validated checkpoint.`,
      { cause },
    );
  }
}
const serial = Effect.runSync(Effect.makeSemaphore(1));
export const jimsimportRequestGate: ProviderRequestGate = (request) =>
  serial.withPermits(1)(
    request.pipe(Effect.ensuring(Effect.sleep("2500 millis"))),
  );

/** Owned complete HTML only: a refused envelope cancels its unread body. */
async function document(
  response: Response,
  url: string,
  signal: AbortSignal,
): Promise<string> {
  const expected = "text/html";
  if (
    response.status !== 200 ||
    response.redirected ||
    (response.url && response.url !== url) ||
    response.headers.has("content-range") ||
    response.headers
      .get("content-type")
      ?.split(";")[0]
      ?.trim()
      .toLowerCase() !== expected
  ) {
    const failure = new Error(
      `Expected complete owned HTTP200 ${expected} at ${url}; received HTTP${response.status}`,
    );
    try {
      await response.body?.cancel();
    } catch (cleanup) {
      throw new AggregateError(
        [failure, cleanup],
        failure.message + "; unread body cancellation also failed",
      );
    }
    throw failure;
  }
  return readIPullUPullResponseText(
    response,
    "Jim's Import " + url,
    signal,
    JIMSIMPORT_MAX_BYTES,
    BodyCheck.enforce("document"),
  );
}

/** No in-place retries: HTTP 429, a 5xx and a 20 s timeout defer the chunk
 * through the shared client (`URG_LANE_REQUEST_RETRY`), so it keeps its
 * validated pages. Callers pace it with `jimsimportRequestGate` outside the
 * shared host turn, so the gate does not hold the lane. */
export function readJimsimportPage(url: string) {
  return Effect.suspend(() => {
    if (
      url !== JIMSIMPORT_OWNER &&
      url !== JIMSIMPORT_CATALOG &&
      ((jimsimportControlPath(url, 1) === null &&
        jimsimportControlPath(url, 2) === null) ||
        URL.parse(url)?.href !== url)
    )
      return Effect.fail(
        new JimsimportProviderError(
          "destination",
          "URL is outside the verified native inventory controls",
        ),
      );
    return Effect.gen(function* () {
      const response = yield* fetchProviderResponse({
        url,
        context: "Jim's Import " + url,
        redirect: "manual",
        headers: { "User-Agent": "JunkyardIndex/1.0", Accept: "text/html" },
        retry: URG_LANE_REQUEST_RETRY,
      });
      let pending: Promise<string> | null = null;
      return yield* Effect.tryPromise({
        try: (interruption) => {
          pending = document(response, url, interruption);
          return pending;
        },
        catch: (cause) => cause,
      }).pipe(
        // Interruption returns only after the body reader is released.
        Effect.ensuring(
          Effect.promise(async () => {
            if (pending)
              await pending.then(
                () => undefined,
                () => undefined,
              );
          }),
        ),
      );
    }).pipe(
      Effect.mapError((cause) =>
        ProviderChunkClock.isDeferral(cause)
          ? cause
          : new JimsimportProviderError("request/body " + url, cause),
      ),
      withProviderDeadline(
        "Jim's Import " + url,
        20_000,
        URG_LANE_REQUEST_RETRY.cooldown,
      ),
    );
  }).pipe(
    sharedProviderHostSlot(url),
    Effect.mapError((cause) =>
      cause instanceof Error && !ProviderChunkClock.isDeferral(cause)
        ? new JimsimportProviderError("shared host " + url, cause)
        : cause,
    ),
  );
}
