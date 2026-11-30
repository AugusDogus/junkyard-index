import { configuredBristolMode, type BristolTransport } from "./bristol-run";
import { readBristolObservation } from "./bristol-observation";
import { ProviderChunkClock } from "./provider-chunk-clock";
import { bristolRequestOrigin, fetchCrawlDocument } from "./crawl-traffic";
import { configuredCrawlBudget } from "./crawl-permit";
import {
  permittedYardGet,
  type CrawlDocumentResponse,
} from "./permitted-yard-get";
import { ALSHNED_YARD } from "./alshned-yard-metadata";
import { ingestionValidation } from "./ingestion-validation";
import { Effect } from "effect";
import { readIPullUPullResponseText } from "./ipullupull-response-text";
import type { ProviderRequestGate } from "./provider-http-client";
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
type BoundDocument = { transport: BristolTransport; ordinal: number };
async function readDocument(
  url: string,
  signal: AbortSignal,
  document?: BoundDocument,
): Promise<string> {
  const budget = configuredCrawlBudget();
  const mode = configuredBristolMode();
  if (mode !== document?.transport.mode || (document && !budget))
    throw new Error(
      "Configured Bristol transport requires a bound durable run and a valid CrawlBudget origin and key. No document was requested.",
    );
  const run = document && {
    day: document.transport.day,
    runId: document.transport.runId,
  };
  if (budget && document && run && mode === "paired")
    return readBristolObservation(budget, run, document.ordinal, url, signal);
  const headers = { "User-Agent": "JunkyardIndex/1.0", Accept: "text/html" };
  const yard = ALSHNED_YARD.code;
  if (budget)
    return permittedYardGet(
      budget,
      { source: "alshned", yard, url, bristolOrigin: ALSHNED_ORIGIN },
      headers,
      signal,
      (response) => readHtml(response, url, signal),
      run,
    );
  const response = await bristolRequestOrigin.run(ALSHNED_ORIGIN, () =>
    fetchCrawlDocument(
      url,
      { method: "GET", redirect: "manual", signal, headers },
      yard,
    ),
  );
  return readHtml(response, url, signal);
}

async function readHtml(
  response: CrawlDocumentResponse,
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
  document?: BoundDocument,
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
            document,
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
    Effect.mapError((cause) =>
      ProviderChunkClock.isDeferral(cause)
        ? cause
        : new AlshnedProviderError(url, cause),
    ),
  );
}
export function alshnedValidated<T>(operation: string, read: () => T) {
  return ingestionValidation({
    try: read,
    catch: (cause) => new AlshnedProviderError(operation, cause),
  });
}
