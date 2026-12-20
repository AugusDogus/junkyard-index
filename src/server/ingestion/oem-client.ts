import { sharedProviderHostSlot } from "./shared-provider-host";
import { Data, Effect } from "effect";
import { readIPullUPullResponseText } from "./ipullupull-response-text";
import { BodyCheck } from "./provider-body";
import {
  ProviderChunkClock,
  ProviderRefusedDeferred,
} from "./provider-chunk-clock";
import { ProviderFailure } from "./provider-failure";
import {
  parseRetryAfterMs,
  type ProviderRequestGate,
} from "./provider-http-client";
import { OEM_ARRIVALS, OEM_MAKES, OEM_ORIGIN, oemOwnedUrl } from "./oem-html";
import { OEM_MAX_BODY_BYTES } from "./oem-cursor";
import { fetchCrawlDocument } from "./crawl-traffic";
import { OEM_YARD } from "./oem-yard-metadata";
import {
  observeProviderDocument,
  retainProviderDocument,
} from "./ordinary-provider-receipts";

export class OemProviderError extends Data.TaggedError("OemProviderError")<{
  operation: string;
  cause: unknown;
}> {
  get message() {
    return `OEM ${this.operation}: ${this.cause instanceof Error ? this.cause.message : String(this.cause)}. Prior inventory is preserved; inspect the saved native response before resuming.`;
  }
}
const serial = Effect.runSync(Effect.makeSemaphore(1));
const requestGate: ProviderRequestGate = (request) =>
  serial.withPermits(1)(
    request.pipe(Effect.ensuring(Effect.sleep("1600 millis"))),
  );
async function document(url: string, signal: AbortSignal): Promise<string> {
  const response = await observeProviderDocument(
    url,
    "GET",
    undefined,
    () =>
      fetchCrawlDocument(
        url,
        {
          method: "GET",
          redirect: "manual",
          signal,
          headers: {
            "User-Agent": "JunkyardIndex/1.0",
            Accept: "text/html",
            Referer: OEM_ORIGIN + "/",
          },
        },
        OEM_YARD.code,
      ),
    OEM_YARD.code,
  );
  if (
    response.status === 429 ||
    response.status === 502 ||
    response.status === 503 ||
    response.status === 504
  ) {
    const retryAfterMs = parseRetryAfterMs(
      response.headers.get("Retry-After"),
      Date.now(),
    );
    const delayMs = Math.max(5 * 60_000, retryAfterMs);
    const deferral = new ProviderRefusedDeferred({
      failure: new ProviderFailure({
        context: "OEM " + url,
        fault:
          response.status === 429
            ? {
                kind: "rate-limited",
                status: 429,
                retryAfterMs: retryAfterMs > 0 ? retryAfterMs : null,
              }
            : {
                kind: "origin-unavailable",
                status: response.status,
                retryAfterMs: retryAfterMs > 0 ? retryAfterMs : null,
              },
      }),
      cooldown: { delayMs, doubling: true, limitMs: 60 * 60_000 },
    });
    try {
      await response.body?.cancel();
    } catch {
      // ignore unread body cancellation failure on transient refusal
    }
    throw deferral;
  }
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
      `Expected complete native HTTP 200 HTML at ${url}; received HTTP ${response.status}`,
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
  const text = await readIPullUPullResponseText(
    response,
    "OEM " + url,
    signal,
    OEM_MAX_BODY_BYTES,
    BodyCheck.enforce("document"),
  );
  retainProviderDocument(response, text);
  return text;
}
/** One owned GET/body lifetime. No retries, redirect following or hidden endpoint. */
export function readOemPage(
  url: string,
  gate: ProviderRequestGate = requestGate,
) {
  return gate(
    Effect.suspend(() => {
      const parsed = oemOwnedUrl(url);
      if (
        !parsed ||
        parsed.href !== url ||
        (![OEM_ARRIVALS, OEM_MAKES].includes(url) &&
          !/^\/parts\/[^/]+(?:\/[^/]+)?\/?$/.test(parsed.pathname))
      )
        return Effect.fail(
          new OemProviderError({
            operation: "request destination",
            cause: "URL is outside the owned donor graph: " + url,
          }),
        );
      const lifetime = new AbortController(),
        deadline = AbortSignal.timeout(40000);
      let pending: Promise<string> | null = null;
      return Effect.tryPromise({
        try: (interrupted) => {
          pending = document(
            url,
            AbortSignal.any([lifetime.signal, interrupted, deadline]),
          );
          return pending;
        },
        catch: (cause) =>
          ProviderChunkClock.isDeferral(cause)
            ? cause
            : new OemProviderError({ operation: "request/body " + url, cause }),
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
          duration: "40 seconds",
          onTimeout: () =>
            new OemProviderError({
              operation: "request/body " + url,
              cause: "Combined request/body deadline exceeded 40 seconds",
            }),
        }),
      );
    }),
  ).pipe(
    sharedProviderHostSlot(url),
    ProviderChunkClock.wrapFailure((cause) =>
      cause instanceof OemProviderError
        ? cause
        : new OemProviderError({ operation: "shared host " + url, cause }),
    ),
  );
}
