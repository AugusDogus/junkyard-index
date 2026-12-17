import { bristolRequestOrigin } from "./crawl-traffic";
import { ingestionValidation } from "./ingestion-validation";
import { Effect } from "effect";
import { readIPullUPullResponseText } from "./ipullupull-response-text";
import {
  ProviderChunkClock,
  ProviderRefusedDeferred,
} from "./provider-chunk-clock";
import { ProviderFailure } from "./provider-failure";
import type { ProviderRequestGate } from "./provider-http-client";
import { shopifyRetryAfter } from "./shopify-yard-client";
import {
  alshnedDonorHandle,
  alshnedListingPage,
  ALSHNED_CONTACT,
  ALSHNED_ORIGIN,
  ALSHNED_MAX_BYTES,
} from "./alshned-parser";

export class AlshnedProviderError extends Error {
  readonly tag = "AlshnedProviderError";
  constructor(
    readonly operation: string,
    cause: unknown,
  ) {
    super(
      `Alshned ${operation}: ${cause instanceof Error ? cause.message : String(cause)}. Prior inventory is preserved. Inspect the native evidence and retain the last validated checkpoint before resuming.`,
      { cause },
    );
  }
}
const serial = Effect.runSync(Effect.makeSemaphore(1));
/** Shared across invocations, including errors and interrupted request cleanup. */
export const alshnedRequestGate: ProviderRequestGate = (request) =>
  serial.withPermits(1)(
    request.pipe(Effect.ensuring(Effect.sleep("2500 millis"))),
  );
const ALSHNED_REFUSAL_COOLDOWN = {
  delayMs: 5 * 60_000,
  doubling: true,
  limitMs: 30 * 60_000,
} as const;

async function readDocument(url: string, signal: AbortSignal): Promise<string> {
  const response = await bristolRequestOrigin.run(ALSHNED_ORIGIN, () =>
    fetch(url, {
      method: "GET",
      redirect: "manual",
      signal,
      headers: { "User-Agent": "JunkyardIndex/1.0", Accept: "text/html" },
    }),
  );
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
    const retryHeader = response.headers.get("retry-after");
    const retryAfterMs =
      retryHeader === null ? null : shopifyRetryAfter(retryHeader);
    const failure =
      response.status === 429 || response.status === 503
        ? new ProviderRefusedDeferred({
            failure: new ProviderFailure({
              context: `Alshned ${url}`,
              fault:
                response.status === 429
                  ? { kind: "rate-limited", status: 429, retryAfterMs }
                  : {
                      kind: "origin-unavailable",
                      status: response.status,
                      retryAfterMs,
                    },
            }),
            cooldown: ALSHNED_REFUSAL_COOLDOWN,
          })
        : new Error(
            `Expected complete unredirected HTTP200 HTML at ${url}; received ${response.status}`,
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
    "Alshned " + url,
    signal,
    ALSHNED_MAX_BYTES,
  );
}
export function fetchAlshnedPage(
  url: string,
  gate: ProviderRequestGate = alshnedRequestGate,
) {
  if (
    URL.parse(url)?.href !== url ||
    (url !== ALSHNED_CONTACT &&
      alshnedListingPage(url) === null &&
      alshnedDonorHandle(url) === null)
  )
    return Effect.fail(
      new AlshnedProviderError(
        "destination",
        "URL is outside the native donor catalog",
      ),
    );
  return gate(
    Effect.suspend(() => {
      const lifetime = new AbortController(),
        deadline = AbortSignal.timeout(25_000);
      let pending: Promise<string> | null = null;
      return Effect.tryPromise({
        try: (interruption) => {
          pending = readDocument(
            url,
            AbortSignal.any([lifetime.signal, deadline, interruption]),
          );
          return pending;
        },
        catch: (cause) => cause,
      }).pipe(
        Effect.ensuring(
          Effect.promise(async () => {
            lifetime.abort();
            if (pending)
              await pending.then(
                () => undefined,
                () => undefined,
              );
          }),
        ),
        Effect.timeoutFail({
          duration: "25 seconds",
          onTimeout: () =>
            new Error(
              "Combined Alshned fetch/body deadline exceeded 25 seconds",
            ),
        }),
      );
    }),
  ).pipe(
    ProviderChunkClock.wrapFailure((cause) => new AlshnedProviderError(url, cause)),
  );
}
export function alshnedValidated<T>(operation: string, read: () => T) {
  return ingestionValidation({
    try: read,
    catch: (cause) => new AlshnedProviderError(operation, cause),
  });
}
