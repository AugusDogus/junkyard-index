import { sharedProviderHostSlot } from "./shared-provider-host";
import { Effect } from "effect";
import { BrowserProfiles } from "./browser-profiles";
import { IngestionProxy } from "./ingestion-proxy";
import { carryRejection } from "./ingestion-validation";
import { readIPullUPullResponseText } from "./ipullupull-response-text";
import { BodyCheck } from "./provider-body";
import {
  DocumentTransport,
  type BrowserSessions,
  type LazyDocumentTransport,
} from "./document-transport";
import { ProviderChunkClock } from "./provider-chunk-clock";
import { Config, Database } from "./context";
import type { ProviderRequestGate } from "./provider-http-client";
import {
  ALLIED_ARRIVALS,
  ALLIED_MAKES,
  ALLIED_ORIGIN,
  alliedBrowsePath,
} from "./allied-html";
import { ALLIED_LITERAL_PARENTHESIS_ROUTES } from "./allied-configuration";
import { AlliedResult } from "./allied-result";

export const ALLIED_REQUEST_TIMEOUT_MS = 45_000;
export const ALLIED_REQUEST_GAP_MS = 2_000;
export const ALLIED_MAX_BODY_BYTES = 2 * 1024 * 1024;
const serial = Effect.runSync(Effect.makeSemaphore(1));
/** Hold the permit through body completion and padding, including failures.
 * Module scope preserves the gap across consecutive connector chunks. */
export const alliedRequestGate: ProviderRequestGate = (request) =>
  serial.withPermits(1)(
    request.pipe(Effect.ensuring(Effect.sleep(`${ALLIED_REQUEST_GAP_MS} millis`))),
  );

async function document(
  url: string,
  signal: AbortSignal,
  transport: DocumentTransport,
): Promise<string> {
  // Published controls stay literal in state. Parentheses are encoded on the
  // wire except on routes probed to list donors only when sent literally.
  const wireUrl = ALLIED_LITERAL_PARENTHESIS_ROUTES.has(new URL(url).pathname)
    ? url
    : url.replaceAll("(", "%28").replaceAll(")", "%29");
  const response = await transport(wireUrl, {
    signal,
    headers: BrowserProfiles.documentHeaders(BrowserProfiles.current(), {
      referer: ALLIED_MAKES,
      fetchSite: "same-origin",
    }),
  });
  if (
    response.status !== 200 ||
    response.redirected ||
    (response.url && response.url !== wireUrl) ||
    response.headers.has("content-range") ||
    response.headers
      .get("content-type")
      ?.split(";")[0]
      ?.trim()
      .toLowerCase() !== "text/html"
  ) {
    const failure = new Error(
      `Expected complete owned HTTP200 text/html at ${url}; received HTTP${response.status}`,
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
    "Allied " + url,
    signal,
    ALLIED_MAX_BODY_BYTES,
    BodyCheck.enforce("document"),
  );
}

/** One Allied document inside its request gate and shared host slot. The
 * transport is resolved there too, so a browser session opens inside the slot
 * and no caller holds a raw transport it could call outside one. Lease,
 * session-capacity and Kernel-cap deferrals pass through as they are; any
 * other session failure is an Allied error. A transport, not the shared
 * response helper: that helper does not propagate Effect interruption into
 * its fetch signal. The shared bounded body reader is reused while this
 * adapter owns one request/body lifetime with no retry. */
export function readAlliedPage(
  url: string,
  gate: ProviderRequestGate = alliedRequestGate,
  transport: LazyDocumentTransport = DocumentTransport.nativeLazy,
) {
  return gate(
    Effect.suspend(() => {
      if (
        URL.parse(url)?.href !== url ||
        (![ALLIED_ORIGIN + "/", ALLIED_ARRIVALS, ALLIED_MAKES].includes(url) &&
          !alliedBrowsePath(url, 1) &&
          !alliedBrowsePath(url, 2))
      )
        return Effect.fail(
          AlliedResult.error(
            "request destination",
            "URL is outside the literal owned native root/make/model graph: " +
              url,
          ),
        );
      return transport.open.pipe(
        ProviderChunkClock.wrapFailure((cause) =>
          AlliedResult.error("browser session " + url, cause.message),
        ),
        Effect.flatMap((documents) => readAlliedDocument(url, documents)),
      );
    }),
  ).pipe(
    sharedProviderHostSlot(url),
    Effect.mapError((cause) =>
      cause instanceof Error && !ProviderChunkClock.isDeferral(cause)
        ? AlliedResult.error("shared host " + url, cause.message)
        : cause,
    ),
  );
}

function readAlliedDocument(url: string, transport: DocumentTransport) {
  return Effect.suspend(() => {
    const lifetime = new AbortController();
    const deadline = AbortSignal.timeout(ALLIED_REQUEST_TIMEOUT_MS);
    let pending: Promise<string> | null = null;
    return Effect.tryPromise({
      try: (interrupted) => {
        pending = document(
          url,
          AbortSignal.any([lifetime.signal, interrupted, deadline]),
          transport,
        );
        return pending;
      },
      catch: (cause) =>
        carryRejection(
          cause,
          AlliedResult.error(
            "request/body " + url,
            cause instanceof Error ? cause.message : String(cause),
          ),
        ),
    }).pipe(
      Effect.ensuring(
        Effect.promise(async () => {
          lifetime.abort();
          // Await release after interruption; preserve the request's original error.
          if (pending)
            await pending.then(
              () => undefined,
              () => undefined,
            );
        }),
      ),
      Effect.timeoutFail({
        duration: "45 seconds",
        onTimeout: () =>
          AlliedResult.error(
            "request/body " + url,
            "Combined request and body deadline exceeded 45 seconds",
          ),
      }),
    );
  });
}

/** Where each chunk's browser lands before its first document: Cloudflare's
 * edge answers it without reaching the site. Allied's URG plugin answers
 * top-level navigations under `/parts/` without a same-origin Referer with
 * HTTP 429 (`x-urg-check: parts`, an inline script that immediately starts a
 * self-navigation, evicting the response body before CDP can read it), while
 * same-origin in-page fetches from this landing carry the origin's Referer
 * and return HTTP 200. */
export const ALLIED_BROWSER_LANDING = ALLIED_ORIGIN + "/cdn-cgi/trace";

/** Cloudflare refuses native requests from Vercel (December 8, 2026) and
 * Allied's URG plugin refuses referer-less top-level navigations under
 * `/parts/`, so a browser session lands on `ALLIED_BROWSER_LANDING` and reads
 * every document by same-origin fetch. It loads nothing else from the site,
 * so every request that reaches it is a document read inside the gate and
 * shared host slot. */
export const acquireAlliedBrowser = (sessions: BrowserSessions) =>
  DocumentTransport.acquireBrowser(
    sessions,
    { fetchAfter: ALLIED_BROWSER_LANDING },
    ALLIED_REQUEST_TIMEOUT_MS,
  );

/** Opt-in residential HTTP proxy transport for Allied, kept alongside the
 * host slot in `readAlliedPage` and pinned to the chunk's sticky session. */
export const alliedProxyTransport = (proxyUrl?: string) =>
  DocumentTransport.proxiedLazy(
    IngestionProxy.withStickySession(
      proxyUrl,
      BrowserProfiles.currentSessionId(),
    ),
    { timeoutMs: ALLIED_REQUEST_TIMEOUT_MS },
  );

/** Allied's sessions from its provider in `BROWSER_PROVIDERS`, metered
 * against Allied's Kernel caps in `Database` when that is Kernel. */
export const alliedSessions = Effect.gen(function* () {
  return DocumentTransport.meteredSourceSessions(
    "allied",
    yield* Config,
    yield* Database,
    "none",
  );
});
