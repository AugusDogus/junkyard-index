import { Effect } from "effect";
import { readIPullUPullResponseText } from "./ipullupull-response-text";
import { ProviderChunkClock } from "./provider-chunk-clock";
import {
  fetchProviderBody,
  type ProviderRequestGate,
  type ProviderRetryPolicy,
} from "./provider-http-client";
import {
  LONESTARIMPORTS_ORIGIN,
  LONESTARIMPORTS_DOCUMENTS,
  LONESTARIMPORTS_MAX_PAGES,
  LONESTARIMPORTS_MAX_BODY_BYTES,
} from "./lonestarimports-yard-metadata";

export class LonestarimportsProviderError extends Error {
  readonly tag = "LonestarimportsProviderError";
  constructor(
    readonly operation: string,
    cause: unknown,
  ) {
    super(
      `Lonestar Imports ${operation}: ${cause instanceof Error ? cause.message : String(cause)}. Prior inventory is preserved; inspect the native evidence and resume from the last validated checkpoint.`,
      { cause },
    );
  }
}
export { LONESTARIMPORTS_MAX_BODY_BYTES } from "./lonestarimports-yard-metadata";
const serial = Effect.runSync(Effect.makeSemaphore(1));
export const lonestarimportsRequestGate: ProviderRequestGate = (request) =>
  serial.withPermits(1)(
    request.pipe(Effect.ensuring(Effect.sleep("2500 millis"))),
  );

/**
 * No request is retried in place, so the gate stays the only pacing. HTTP 429,
 * a 5xx or a 20 s timeout defers the chunk through the shared provider client
 * instead of failing it: on Dec 4 page 49 answered HTTP 500 at 07:10 UTC and
 * the run was rejected after two step retries seconds apart, while a retry at
 * 09:27 was accepted. A chunk that validated pages returns that checkpoint,
 * and the source waits the default cooldown (5, 15, 35 and 60 minutes,
 * honoring a longer Retry-After) before resending the page.
 */
export const LONESTARIMPORTS_REQUEST_RETRY = {
  timeoutMs: 20_000,
  retryLimit: 0,
  retryNetworkErrors: false,
  deferStatuses: [429, 500, 502, 503, 504],
} as const satisfies Partial<ProviderRetryPolicy>;

async function document(
  url: string,
  response: Response,
  signal: AbortSignal,
): Promise<string> {
  const expected =
    new URL(url).pathname === "/api/new-arrivals"
      ? "application/json"
      : "text/html";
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
    "Lonestar Imports " + url,
    signal,
    LONESTARIMPORTS_MAX_BODY_BYTES,
  );
}

export function lonestarimportsAllowedUrl(raw: string): boolean {
  const url = URL.parse(raw);
  if (
    !url ||
    url.origin !== LONESTARIMPORTS_ORIGIN ||
    url.username ||
    url.password ||
    url.hash
  )
    return false;
  if (
    LONESTARIMPORTS_DOCUMENTS.some(
      (path) => raw === LONESTARIMPORTS_ORIGIN + path,
    )
  )
    return true;
  const page = /^\?page=([1-9]\d{0,2})$/.exec(url.search)?.[1];
  return (
    url.pathname === "/api/new-arrivals" &&
    page !== undefined &&
    Number(page) <= LONESTARIMPORTS_MAX_PAGES &&
    raw === LONESTARIMPORTS_ORIGIN + url.pathname + url.search
  );
}

/** No in-place retries. The gate owns the entire request/body lifetime and
 * completion gap; one 20 s attempt timer covers headers and bounded body. */
export function readLonestarimportsPage(
  url: string,
  gate: ProviderRequestGate = lonestarimportsRequestGate,
) {
  return gate(
    Effect.suspend(() => {
      if (!lonestarimportsAllowedUrl(url))
        return Effect.fail(
          new LonestarimportsProviderError(
            "destination",
            "URL is outside the verified native inventory controls",
          ),
        );
      return fetchProviderBody({
        url,
        context: "Lonestar Imports " + url,
        redirect: "manual",
        headers: {
          "User-Agent": "JunkyardIndex/1.0",
          Accept: "text/html, application/json",
        },
        retry: LONESTARIMPORTS_REQUEST_RETRY,
        read: (response, signal) => document(url, response, signal),
      }).pipe(
        ProviderChunkClock.wrapFailure(
          (cause) =>
            new LonestarimportsProviderError("request/body " + url, cause),
        ),
      );
    }),
  );
}
