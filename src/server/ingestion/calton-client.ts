import {
  sharedProviderHostSlot,
  URG_LANE_REQUEST_RETRY,
} from "./shared-provider-host";
import { Effect } from "effect";
import { carryRejection } from "./ingestion-validation";
import { readIPullUPullResponseText } from "./ipullupull-response-text";
import { BodyCheck } from "./provider-body";
import { ProviderChunkClock } from "./provider-chunk-clock";
import {
  fetchProviderResponse,
  withProviderDeadline,
  type ProviderRequestGate,
} from "./provider-http-client";
import { CALTON_MAKES, CALTON_ROOT, CaltonError } from "./calton-contract";
import { caltonOwnedUrl } from "./calton-html";

export const CALTON_REQUEST_TIMEOUT_MS = 20_000;
/** Saved census: largest observed body 1,240,697 bytes at 493 Accord cards.
 * This matches the capture's 2 MiB guard, not the small test graph. */
export const CALTON_MAX_BODY_BYTES = 2 * 1024 * 1024;
const serial = Effect.runSync(Effect.makeSemaphore(1));
export const caltonRequestGate: ProviderRequestGate = (request) =>
  serial.withPermits(1)(
    request.pipe(Effect.ensuring(Effect.sleep("1600 millis"))),
  );

/** Owned complete HTML only: a refused envelope cancels its unread body. */
async function document(
  response: Response,
  url: string,
  signal: AbortSignal,
): Promise<string> {
  if (
    response.status !== 200 ||
    response.redirected ||
    (response.url && response.url !== url) ||
    response.headers.has("content-range") ||
    response.headers
      .get("content-type")
      ?.split(";")[0]
      ?.trim()
      .toLowerCase() !== "text/html"
  ) {
    const failure = new Error(
      `Expected complete owned HTTP 200 text/html at ${url}; received HTTP ${response.status}`,
    );
    try {
      await response.body?.cancel();
    } catch (cleanup) {
      throw new AggregateError(
        [failure, cleanup],
        failure.message + "; unread response cancellation also failed",
      );
    }
    throw failure;
  }
  return readIPullUPullResponseText(
    response,
    "Calton " + url,
    signal,
    CALTON_MAX_BODY_BYTES,
    BodyCheck.enforce("document"),
  );
}

/** One request/body lifetime with no in-place retry, redirects or hidden
 * detail endpoint. HTTP 429, a 5xx and a 20 s timeout defer the chunk through
 * the shared client (`URG_LANE_REQUEST_RETRY`), so it keeps its validated
 * pages. Callers pace it with `caltonRequestGate` outside the shared host
 * turn, so the gate does not hold the lane. */
export function readCaltonPage(url: string) {
  return Effect.suspend(() => {
    const parsed = caltonOwnedUrl(url);
    if (
      !parsed ||
      parsed.href !== url ||
      (![CALTON_ROOT, CALTON_MAKES].includes(url) &&
        !/^\/parts\/[^/]+(?:\/[^/]+)?$/.test(parsed.pathname))
    )
      return Effect.fail(
        CaltonError.create(
          "request destination",
          "URL is outside the owned root/make/model graph: " + url,
        ),
      );
    return Effect.gen(function* () {
      const response = yield* fetchProviderResponse({
        url,
        context: "Calton " + url,
        redirect: "manual",
        headers: { "User-Agent": "JunkyardIndex/1.0", Accept: "text/html" },
        retry: URG_LANE_REQUEST_RETRY,
      });
      let pending: Promise<string> | null = null;
      return yield* Effect.tryPromise({
        try: (interrupted) => {
          pending = document(response, url, interrupted);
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
          : carryRejection(
              cause,
              CaltonError.create(
                "request/body " + url,
                cause instanceof Error ? cause.message : String(cause),
              ),
            ),
      ),
      withProviderDeadline(
        "Calton " + url,
        CALTON_REQUEST_TIMEOUT_MS,
        URG_LANE_REQUEST_RETRY.cooldown,
      ),
    );
  }).pipe(
    sharedProviderHostSlot(url),
    Effect.mapError((cause) =>
      cause instanceof Error && !ProviderChunkClock.isDeferral(cause)
        ? CaltonError.create("shared host " + url, cause.message)
        : cause,
    ),
  );
}
