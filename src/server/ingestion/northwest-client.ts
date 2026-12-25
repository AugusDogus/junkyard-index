import { sharedProviderHostSlot } from "./shared-provider-host";
import { Data, Effect, Either } from "effect";
import {
  BrowserProfiles,
  type BrowserProfile,
  type CrawlSessionState,
} from "./browser-profiles";
import { IngestionProxy } from "./ingestion-proxy";
import { BrowserSessionError } from "./errors";
import { ProviderChunkClock } from "./provider-chunk-clock";
import type { ProviderRequestGate } from "./provider-http-client";
import { readIPullUPullResponseText } from "./ipullupull-response-text";
import { retainProviderDocument } from "./ordinary-provider-receipts";
import { BodyCheck } from "./provider-body";
import {
  DocumentTransport,
  type BrowserProviderKeys,
  type BrowserSessions,
  type LazyDocumentTransport,
} from "./document-transport";
import {
  NORTHWEST_MAKES,
  NORTHWEST_ORIGIN,
  NORTHWEST_ROOT,
  northwestBrowsePath,
} from "./northwest-yard-metadata";

const NORTHWEST_REQUEST_TIMEOUT_MS = 20_000;
const NORTHWEST_GATE_SLEEP_MS = 1_600;
/** The longest a page after a turn's first can take: the URG gap before it,
 * its 20-second request deadline and the 1.6-second gate after it. */
export const NORTHWEST_PAGE_MS =
  3_500 + NORTHWEST_REQUEST_TIMEOUT_MS + NORTHWEST_GATE_SLEEP_MS;
/** Bounded per-request retries when a proxied Evomi peer returns HTTP 403. */
export const NORTHWEST_PROXY_403_MAX_RETRIES = 2;
/** Bounded per-chunk Evomi sticky session rotations across all pages. */
export const NORTHWEST_PROXY_403_MAX_ROTATIONS_PER_CHUNK = 4;

export interface NorthwestProxySessionControl {
  /** Browser profile paired with the active sticky proxy session. */
  readonly currentProfile: () => BrowserProfile;
  /** Whether the chunk still has remaining Evomi rotation budget. */
  readonly canRotate: () => boolean;
  /** Rotates to a fresh Evomi sticky session and matching browser profile for
   * the retry and all subsequent requests in the chunk. Returns false once the
   * chunk rotation cap is spent or if no distinct sticky session can be formed. */
  readonly rotate: () => boolean;
}

export interface NorthwestLazyDocumentTransport extends LazyDocumentTransport {
  readonly proxySession?: NorthwestProxySessionControl;
}

export interface NorthwestProxyTransportOptions {
  readonly maxChunkRotations?: number;
  readonly createSession?: () => CrawlSessionState;
}

export class NorthwestProviderError extends Data.TaggedError(
  "NorthwestProviderError",
)<{
  operation: string;
  cause: unknown;
}> {
  override get message() {
    const detail =
      this.cause instanceof Error ? this.cause.message : String(this.cause);
    return `Northwest ${this.operation}: ${detail}. No advanced checkpoint was accepted; prior inventory is preserved. Inspect the native source and resume only from the last validated checkpoint.`;
  }
}

class NorthwestHttpStatusError extends Error {
  readonly status: number;
  readonly redirected: boolean;

  constructor(status: number, redirected: boolean) {
    super(
      "Expected complete unredirected Northwest HTTP200 text/html, received " +
        status,
    );
    this.name = "NorthwestHttpStatusError";
    this.status = status;
    this.redirected = redirected;
  }
}

function isNorthwestHttp403(error: unknown): boolean {
  return (
    error instanceof NorthwestProviderError &&
    error.cause instanceof NorthwestHttpStatusError &&
    error.cause.status === 403 &&
    !error.cause.redirected
  );
}

async function readNorthwestDocument(
  url: string,
  signal: AbortSignal,
  transport: DocumentTransport,
  profile: BrowserProfile,
): Promise<string> {
  const response = await transport(url, {
    signal,
    headers: BrowserProfiles.documentHeaders(profile, {
      referer: NORTHWEST_ROOT,
      fetchSite: "same-origin",
    }),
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
    const refusal = new NorthwestHttpStatusError(
      response.status,
      response.redirected,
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
  const raw = await readIPullUPullResponseText(
    response,
    "Northwest " + url,
    signal,
    2 * 1024 * 1024,
    BodyCheck.enforce("document"),
  );
  retainProviderDocument(response, raw);
  return raw;
}

/** Native requests, with no lease or session. */
export const NORTHWEST_NATIVE_TRANSPORT: NorthwestLazyDocumentTransport =
  DocumentTransport.nativeLazy;

/** One Northwest document inside its request gate and URG host slot. The
 * transport is resolved there too, so a browser session opens inside the slot
 * and no caller ever holds a raw transport it could call outside one. Lease,
 * session and deferral failures pass through as they are. When using a
 * rotatable Evomi sticky proxy transport, an unredirected HTTP 403 rotates to
 * a fresh sticky session and browser profile and retries inside the same gate,
 * host slot, and chunk clock bounds up to `NORTHWEST_PROXY_403_MAX_RETRIES`. */
export function fetchNorthwestPage(
  url: string,
  gate: ProviderRequestGate,
  transport: NorthwestLazyDocumentTransport = NORTHWEST_NATIVE_TRANSPORT,
) {
  const singleAttempt = gate(
    Effect.suspend(() => {
      if (
        ![NORTHWEST_ROOT, NORTHWEST_MAKES].includes(url) &&
        !northwestBrowsePath(url, 1) &&
        !northwestBrowsePath(url, 2)
      )
        return Effect.fail(
          new NorthwestProviderError({
            operation: url,
            cause: new Error(
              "Destination is outside the finite Northwest browse graph",
            ),
          }),
        );
      return transport.open.pipe(
        Effect.flatMap((documents) =>
          readNorthwestPage(
            url,
            documents,
            transport.proxySession?.currentProfile() ??
              BrowserProfiles.current(),
          ),
        ),
      );
    }),
  ).pipe(
    sharedProviderHostSlot(url),
    Effect.mapError((cause) =>
      cause instanceof NorthwestProviderError ||
      cause instanceof BrowserSessionError ||
      ProviderChunkClock.isDeferral(cause)
        ? cause
        : new NorthwestProviderError({ operation: url, cause }),
    ),
  );

  const proxySession = transport.proxySession;
  if (!proxySession) return singleAttempt;

  return Effect.gen(function* () {
    for (let retry = 0; ; retry++) {
      const outcome = yield* Effect.either(singleAttempt);
      if (Either.isRight(outcome)) return outcome.right;
      const error = outcome.left;
      if (
        !isNorthwestHttp403(error) ||
        retry >= NORTHWEST_PROXY_403_MAX_RETRIES ||
        !proxySession.canRotate()
      ) {
        return yield* Effect.fail(error);
      }
      if (!(yield* ProviderChunkClock.fits(NORTHWEST_PAGE_MS))) {
        return yield* Effect.flip(
          ProviderChunkClock.deferred(NORTHWEST_ORIGIN, "work"),
        );
      }
      if (!(yield* ProviderChunkClock.workFits(NORTHWEST_PAGE_MS))) {
        return yield* Effect.flip(
          ProviderChunkClock.deferred(NORTHWEST_ORIGIN, "allowance"),
        );
      }
      if (!proxySession.rotate()) {
        return yield* Effect.fail(error);
      }
      yield* Effect.logWarning(
        `Northwest ${url} returned HTTP 403 via sticky proxy; rotated Evomi session (retry ${retry + 1}/${NORTHWEST_PROXY_403_MAX_RETRIES}).`,
      );
    }
  });
}

function readNorthwestPage(
  url: string,
  transport: DocumentTransport,
  profile: BrowserProfile,
) {
  const lifetime = new AbortController();
  const deadline = AbortSignal.timeout(NORTHWEST_REQUEST_TIMEOUT_MS);
  let pending: Promise<string> | null = null;
  return Effect.tryPromise({
    try: (interruption) => {
      pending = readNorthwestDocument(
        url,
        AbortSignal.any([lifetime.signal, interruption, deadline]),
        transport,
        profile,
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
      duration: NORTHWEST_REQUEST_TIMEOUT_MS,
      onTimeout: () =>
        new Error("Combined request/body deadline exceeded 20 seconds"),
    }),
    Effect.mapError(
      (cause) => new NorthwestProviderError({ operation: url, cause }),
    ),
  );
}

// Match Central's post-completion URG pacing, with one request at a time.
export const northwestRequestGate: ProviderRequestGate = (request) =>
  request.pipe(Effect.ensuring(Effect.sleep(NORTHWEST_GATE_SLEEP_MS)));

/** Where each chunk's browser lands before its first document: Cloudflare's
 * edge answers it without reaching the site. Since December 11, 2026,
 * Cloudflare answers top-level navigations under `/parts/` with a managed
 * challenge (HTTP 403, which Chrome first reports as a 307 to the same URL
 * while it retries with client hints), but serves the same browser's
 * same-origin in-page fetches with HTTP 200. */
export const NORTHWEST_BROWSER_LANDING = NORTHWEST_ORIGIN + "/cdn-cgi/trace";

/** Opt-in residential HTTP proxy transport for Northwest, kept beside the
 * host slot in `fetchNorthwestPage` and pinned to the chunk's sticky session.
 * For Evomi residential proxies, exposes bounded sticky-session and browser
 * profile rotation on HTTP 403 while keeping subsequent requests in the chunk
 * on the rotated session. Non-Evomi and direct transports stay fail-closed. */
export const northwestProxyTransport = (
  proxyUrl?: string,
  options: NorthwestProxyTransportOptions = {},
): NorthwestLazyDocumentTransport => {
  const trimmedBase = proxyUrl?.trim() || undefined;
  if (!trimmedBase || !IngestionProxy.isEvomiProxy(trimmedBase)) {
    return DocumentTransport.proxiedLazy(trimmedBase);
  }
  const maxChunkRotations = Math.max(
    0,
    options.maxChunkRotations ?? NORTHWEST_PROXY_403_MAX_ROTATIONS_PER_CHUNK,
  );
  const createSession = options.createSession ?? BrowserProfiles.createSession;
  let sessionId = BrowserProfiles.currentSessionId();
  let profile = BrowserProfiles.current();
  let activeProxyUrl = IngestionProxy.withStickySession(trimmedBase, sessionId);
  let activeTransport = DocumentTransport.proxied(activeProxyUrl);
  let rotationsUsed = 0;

  const proxySession: NorthwestProxySessionControl = {
    currentProfile: () => profile,
    canRotate: () => rotationsUsed < maxChunkRotations,
    rotate: () => {
      if (rotationsUsed >= maxChunkRotations) return false;
      for (let attempt = 0; attempt < 5; attempt++) {
        const candidate = createSession();
        const candidateUrl = IngestionProxy.withStickySession(
          trimmedBase,
          candidate.sessionId,
        );
        if (
          candidate.sessionId !== sessionId &&
          candidateUrl !== undefined &&
          candidateUrl !== activeProxyUrl
        ) {
          rotationsUsed += 1;
          sessionId = candidate.sessionId;
          profile = candidate.profile;
          activeProxyUrl = candidateUrl;
          activeTransport = DocumentTransport.proxied(activeProxyUrl);
          return true;
        }
      }
      return false;
    },
  };

  return {
    lease: Effect.void,
    open: Effect.sync(() => activeTransport),
    proxySession,
  };
};

/** Cloudflare refuses native requests from Vercel and challenges browser
 * navigations, so a browser session lands on `NORTHWEST_BROWSER_LANDING` and
 * reads every document by same-origin fetch. The transports live here,
 * beside the host slot every Northwest request takes, so the connector's URG
 * turns only reach them through `fetchNorthwestPage`, which also resolves
 * them. */
export const acquireNorthwestBrowser = (sessions: BrowserSessions) =>
  DocumentTransport.acquireBrowser(sessions, {
    fetchAfter: NORTHWEST_BROWSER_LANDING,
  });

/** Northwest's browser sessions from its provider in `BROWSER_PROVIDERS`,
 * under that provider's session lease. Northwest is a URG lane, and the URG
 * plugin's own requests are what the lane meters, so its pages load no
 * subresources that reach the site. */
export const northwestBrowserSessions = (keys: BrowserProviderKeys) =>
  DocumentTransport.sourceSessions("northwest", keys, "none");
