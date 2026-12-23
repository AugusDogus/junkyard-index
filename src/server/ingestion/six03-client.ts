import { Data, Effect } from "effect";
import {
  parseRetryAfterMs,
  type ProviderRequestGate,
} from "./provider-http-client";
import { readIPullUPullResponseText } from "./ipullupull-response-text";
import { DocumentTransport, type BrowserSessions } from "./document-transport";
import {
  SIX03_CATALOG,
  SIX03_CONTACT,
  six03DonorPath,
} from "./six03-yard-metadata";

/**
 * Per-GET budget for headers, body and the combined deadline. WordPress +
 * Cloudflare DYNAMIC pages occasionally stall past 20 s (observed 2026-12-17
 * and 2026-12-18 on donor articles), so 35 s gives transient origin stalls
 * headroom without holding a chunk open for long.
 */
export const SIX03_REQUEST_TIMEOUT_MS = 35_000;

/** Browser timeout outlasts the client's GET budget so slow pages classify
 * cleanly as `Six03TransientFailure` instead of opaque browser errors. */
export const SIX03_BROWSER_REQUEST_TIMEOUT_MS =
  SIX03_REQUEST_TIMEOUT_MS + 5_000;

export class Six03ProviderError extends Data.TaggedError("Six03ProviderError")<{
  operation: string;
  cause: unknown;
}> {
  override get message() {
    const detail =
      this.cause instanceof Error ? this.cause.message : String(this.cause);
    return `Six03 ${this.operation}: ${detail}. No advanced checkpoint was accepted; prior inventory is preserved. Inspect the native source and resume only from the last validated checkpoint.`;
  }
}

/** One GET that timed out, answered HTTP 5xx, or was rate-limited with HTTP
 * 429. The connector may resend it once or pause at the last validated
 * checkpoint instead of discarding a multi-chunk crawl. */
export class Six03TransientFailure extends Data.TaggedError(
  "Six03TransientFailure",
)<{
  url: string;
  cause: unknown;
  rateLimited: null | { retryAfterMs: number };
}> {
  override get message() {
    const detail =
      this.cause instanceof Error ? this.cause.message : String(this.cause);
    return `Six03 ${this.url}: ${detail}. No advanced checkpoint was accepted; prior inventory is preserved. Inspect the native source and resume only from the last validated checkpoint.`;
  }
}

class Six03ServerStatus extends Error {}

class Six03RateLimited extends Error {
  readonly retryAfterMs: number;
  constructor(retryAfter: string | null) {
    const retryAfterMs = parseRetryAfterMs(retryAfter, Date.now());
    super(
      "Expected complete unredirected Six03 HTTP200 text/html, received 429" +
        (retryAfter === null ? "" : ` (Retry-After ${JSON.stringify(retryAfter)})`),
    );
    this.retryAfterMs = retryAfterMs;
  }
}

class Six03TimeoutError extends Error {}

function isTransientCause(cause: unknown): boolean {
  return (
    cause instanceof Six03TimeoutError ||
    cause instanceof Six03ServerStatus ||
    cause instanceof Six03RateLimited ||
    (cause instanceof DOMException && cause.name === "TimeoutError")
  );
}

async function readSix03Document(
  url: string,
  signal: AbortSignal,
  transport: DocumentTransport,
): Promise<string> {
  const response = await transport(url, {
    signal,
    headers: {
      "User-Agent":
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",
      Accept:
        "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
      "Accept-Language": "en-US,en;q=0.9",
      Referer: SIX03_CATALOG,
      "Sec-Fetch-Dest": "document",
      "Sec-Fetch-Mode": "navigate",
      "Sec-Fetch-Site": "same-origin",
    },
  });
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
    const refusal =
      response.status >= 500
        ? new Six03ServerStatus(
            "Expected complete unredirected Six03 HTTP200 text/html, received " +
              response.status,
          )
        : response.status === 429
          ? new Six03RateLimited(response.headers.get("retry-after"))
          : new Error(
              "Expected complete unredirected Six03 HTTP200 text/html, received " +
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
    "Six03 " + url,
    signal,
    2 * 1024 * 1024,
  );
}

export function fetchSix03Page(
  url: string,
  gate: ProviderRequestGate,
  transport: DocumentTransport = DocumentTransport.native,
  timeoutMs = SIX03_REQUEST_TIMEOUT_MS,
) {
  return gate(
    Effect.suspend(() => {
      if (![SIX03_CATALOG, SIX03_CONTACT].includes(url) && !six03DonorPath(url))
        return Effect.fail(
          new Error("Destination is outside the finite Six03 browse graph"),
        );
      const lifetime = new AbortController();
      const deadline = AbortSignal.timeout(timeoutMs);
      let pending: Promise<string> | null = null;
      return Effect.tryPromise({
        try: (interruption) => {
          pending = readSix03Document(
            url,
            AbortSignal.any([lifetime.signal, interruption, deadline]),
            transport,
          );
          return pending;
        },
        catch: (cause) => cause,
      }).pipe(
        Effect.ensuring(
          Effect.promise(async () => {
            lifetime.abort();
            // The request effect owns its failure. Cleanup awaits transport/body
            // release on interruption without replacing that original failure.
            if (pending)
              await pending.then(
                () => undefined,
                () => undefined,
              );
          }),
        ),
        Effect.timeoutFail({
          duration: timeoutMs,
          onTimeout: () =>
            new Six03TimeoutError(
              `Combined request/body deadline exceeded ${Math.round(timeoutMs / 1000)} seconds`,
            ),
        }),
      );
    }),
  ).pipe(
    Effect.mapError((cause) =>
      isTransientCause(cause)
        ? new Six03TransientFailure({
            url,
            cause,
            rateLimited:
              cause instanceof Six03RateLimited
                ? { retryAfterMs: cause.retryAfterMs }
                : null,
          })
        : new Six03ProviderError({ operation: url, cause }),
    ),
  );
}

/** Cloudflare refuses native requests from Vercel, so a browser session
 * navigates once and reads later documents by same-origin fetch. */
export const acquireSix03Browser = (sessions: BrowserSessions) =>
  DocumentTransport.acquireBrowser(
    sessions,
    "fetch",
    SIX03_BROWSER_REQUEST_TIMEOUT_MS,
  );
