import { Data, Effect, Either } from "effect";
import {
  BrowserProfiles,
  type BrowserProfile,
  type CrawlSessionState,
} from "./browser-profiles";
import { IngestionProxy } from "./ingestion-proxy";
import { ProviderChunkClock } from "./provider-chunk-clock";
import {
  parseRetryAfterMs,
  type ProviderRequestGate,
} from "./provider-http-client";
import { readProviderRefusalDiagnostics } from "./provider-refusal-diagnostics";
import { readIPullUPullResponseText } from "./ipullupull-response-text";
import {
  DocumentTransport,
  type BrowserOpenError,
  type BrowserSessions,
  type LazyDocumentTransport,
} from "./document-transport";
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

/** Bounded per-request retries when a proxied Evomi peer returns HTTP 403
 * without a Retry-After header. */
export const SIX03_PROXY_403_MAX_RETRIES = 2;

/** Bounded per-chunk Evomi sticky session rotations across all pages. */
export const SIX03_PROXY_403_MAX_ROTATIONS_PER_CHUNK = 4;

/** Chunk work headroom kept in reserve before issuing a rotated 403 retry. */
const SIX03_ROTATION_RESERVE_MS = 10_000;

export interface Six03ProxySessionControl {
  /** Browser profile paired with the active sticky proxy session. */
  readonly currentProfile: () => BrowserProfile;
  /** Whether the chunk still has remaining Evomi rotation budget. */
  readonly canRotate: () => boolean;
  /** Rotates to a fresh Evomi sticky session and matching browser profile for
   * the retry and all subsequent requests in the chunk. Returns false once the
   * chunk rotation cap is spent or if no distinct sticky session can be formed. */
  readonly rotate: () => boolean;
  /** Redacts active proxy URL credentials from an error before surfacing it. */
  readonly redactError: (cause: unknown) => unknown;
}

export interface Six03LazyDocumentTransport extends LazyDocumentTransport {
  readonly proxySession?: Six03ProxySessionControl;
}

export interface Six03ProxyTransportOptions {
  readonly maxChunkRotations?: number;
  readonly createSession?: () => CrawlSessionState;
}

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
  constructor(retryAfter: string | null, diagnostics: string) {
    const retryAfterMs = parseRetryAfterMs(retryAfter, Date.now());
    super(
      "Expected complete unredirected Six03 HTTP200 text/html, received 429" +
        (retryAfter === null
          ? ""
          : ` (Retry-After ${JSON.stringify(retryAfter)})`) +
        diagnostics,
    );
    this.retryAfterMs = retryAfterMs;
  }
}

class Six03HttpStatusError extends Error {
  readonly status: number;
  readonly redirected: boolean;
  readonly hasRetryAfter: boolean;

  constructor(
    status: number,
    redirected: boolean,
    retryAfter: string | null,
    diagnostics: string,
  ) {
    const trimmedRetryAfter = retryAfter?.trim() ?? "";
    super(
      "Expected complete unredirected Six03 HTTP200 text/html, received " +
        status +
        (trimmedRetryAfter.length === 0
          ? ""
          : ` (Retry-After ${JSON.stringify(trimmedRetryAfter)})`) +
        diagnostics,
    );
    this.name = "Six03HttpStatusError";
    this.status = status;
    this.redirected = redirected;
    this.hasRetryAfter = trimmedRetryAfter.length > 0;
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

function isSix03Rotatable403(error: unknown): error is Six03ProviderError {
  return (
    error instanceof Six03ProviderError &&
    error.cause instanceof Six03HttpStatusError &&
    error.cause.status === 403 &&
    !error.cause.redirected &&
    !error.cause.hasRetryAfter
  );
}

function isLazyTransport(
  transport: DocumentTransport | Six03LazyDocumentTransport,
): transport is Six03LazyDocumentTransport {
  return typeof transport !== "function";
}

async function readSix03Document(
  url: string,
  signal: AbortSignal,
  transport: DocumentTransport,
  profile: BrowserProfile,
): Promise<string> {
  const response = await transport(url, {
    signal,
    headers: BrowserProfiles.documentHeaders(profile, {
      referer: SIX03_CATALOG,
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
    const { diagnostics, cancelError } = await readProviderRefusalDiagnostics(
      response,
      signal,
    );
    const safeDiagnostics = IngestionProxy.redact(diagnostics);
    const retryAfter = response.headers.get("retry-after");
    const refusal =
      response.status >= 500
        ? new Six03ServerStatus(
            "Expected complete unredirected Six03 HTTP200 text/html, received " +
              response.status +
              safeDiagnostics,
          )
        : response.status === 429
          ? new Six03RateLimited(retryAfter, safeDiagnostics)
          : new Six03HttpStatusError(
              response.status,
              response.redirected,
              retryAfter,
              safeDiagnostics,
            );
    if (cancelError !== null) {
      throw new AggregateError(
        [refusal, cancelError],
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
  transport?: DocumentTransport,
  timeoutMs?: number,
): Effect.Effect<string, Six03ProviderError | Six03TransientFailure>;
export function fetchSix03Page(
  url: string,
  gate: ProviderRequestGate,
  transport: Six03LazyDocumentTransport,
  timeoutMs?: number,
): Effect.Effect<
  string,
  Six03ProviderError | Six03TransientFailure | BrowserOpenError
>;
export function fetchSix03Page(
  url: string,
  gate: ProviderRequestGate,
  transport:
    | DocumentTransport
    | Six03LazyDocumentTransport = DocumentTransport.native,
  timeoutMs = SIX03_REQUEST_TIMEOUT_MS,
): Effect.Effect<
  string,
  Six03ProviderError | Six03TransientFailure | BrowserOpenError
> {
  const openTransport: Effect.Effect<DocumentTransport, BrowserOpenError> =
    isLazyTransport(transport) ? transport.open : Effect.succeed(transport);
  const proxySession = isLazyTransport(transport)
    ? transport.proxySession
    : undefined;

  const singleAttempt = openTransport.pipe(
    Effect.flatMap((documents) =>
      gate(
        Effect.suspend(() => {
          if (
            ![SIX03_CATALOG, SIX03_CONTACT].includes(url) &&
            !six03DonorPath(url)
          )
            return Effect.fail(
              new Error("Destination is outside the finite Six03 browse graph"),
            );
          const profile =
            proxySession?.currentProfile() ?? BrowserProfiles.current();
          const lifetime = new AbortController();
          const deadline = AbortSignal.timeout(timeoutMs);
          let pending: Promise<string> | null = null;
          return Effect.tryPromise({
            try: (interruption) => {
              pending = readSix03Document(
                url,
                AbortSignal.any([lifetime.signal, interruption, deadline]),
                documents,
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
              duration: timeoutMs,
              onTimeout: () =>
                new Six03TimeoutError(
                  `Combined request/body deadline exceeded ${Math.round(timeoutMs / 1000)} seconds`,
                ),
            }),
          );
        }),
      ).pipe(
        Effect.mapError((cause) => {
          const redacted = proxySession
            ? proxySession.redactError(cause)
            : IngestionProxy.redactError(cause);
          return isTransientCause(cause)
            ? new Six03TransientFailure({
                url,
                cause: redacted,
                rateLimited:
                  cause instanceof Six03RateLimited
                    ? { retryAfterMs: cause.retryAfterMs }
                    : null,
              })
            : new Six03ProviderError({ operation: url, cause: redacted });
        }),
      ),
    ),
  );

  if (!proxySession) return singleAttempt;

  return Effect.gen(function* () {
    for (let retry = 0; ; retry++) {
      const outcome = yield* Effect.either(singleAttempt);
      if (Either.isRight(outcome)) return outcome.right;
      const error = outcome.left;
      if (
        !isSix03Rotatable403(error) ||
        retry >= SIX03_PROXY_403_MAX_RETRIES ||
        !proxySession.canRotate()
      ) {
        return yield* Effect.fail(error);
      }
      if (
        !(yield* ProviderChunkClock.workFits(
          timeoutMs + SIX03_ROTATION_RESERVE_MS,
        ))
      ) {
        return yield* Effect.fail(
          new Six03TransientFailure({
            url,
            cause: error.cause,
            rateLimited: null,
          }),
        );
      }
      if (!proxySession.rotate()) {
        return yield* Effect.fail(error);
      }
      yield* Effect.logWarning(
        `Six03 ${url} returned HTTP 403 via sticky proxy; rotated Evomi session (retry ${retry + 1}/${SIX03_PROXY_403_MAX_RETRIES}).`,
      );
    }
  });
}

/** Opt-in residential HTTP proxy transport for Six03 pinned to the chunk's
 * sticky session. For Evomi residential proxies, exposes bounded sticky-session
 * and browser profile rotation on HTTP 403 without Retry-After while keeping
 * subsequent requests in the chunk on the rotated session. Non-Evomi and direct
 * transports stay fail-closed. */
export const six03ProxyTransport = (
  proxyUrl?: string,
  options: Six03ProxyTransportOptions = {},
): Six03LazyDocumentTransport => {
  const trimmedBase = proxyUrl?.trim() || undefined;
  if (!trimmedBase || !IngestionProxy.isEvomiProxy(trimmedBase)) {
    return DocumentTransport.proxiedLazy(trimmedBase);
  }
  const maxChunkRotations = Math.max(
    0,
    options.maxChunkRotations ?? SIX03_PROXY_403_MAX_ROTATIONS_PER_CHUNK,
  );
  const createSession = options.createSession ?? BrowserProfiles.createSession;
  let sessionId = BrowserProfiles.currentSessionId();
  let profile = BrowserProfiles.current();
  let activeProxyUrl = IngestionProxy.withStickySession(trimmedBase, sessionId);
  let activeTransport = DocumentTransport.proxied(activeProxyUrl);
  let rotationsUsed = 0;

  const proxySession: Six03ProxySessionControl = {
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
    redactError: (cause) =>
      IngestionProxy.redactError(cause, activeProxyUrl ?? trimmedBase),
  };

  return {
    lease: Effect.void,
    open: Effect.sync(() => activeTransport),
    proxySession,
  };
};

/** Cloudflare refuses native requests from Vercel, so a browser session
 * navigates once and reads later documents by same-origin fetch. */
export const acquireSix03Browser = (sessions: BrowserSessions) =>
  DocumentTransport.acquireBrowser(
    sessions,
    "fetch",
    SIX03_BROWSER_REQUEST_TIMEOUT_MS,
  );
