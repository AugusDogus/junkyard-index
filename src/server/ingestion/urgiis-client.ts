import { IisSupplierIdentityError } from "./iis-supplier-identity";
import {
  ProviderChunkClock,
  ProviderTurnDeferred,
  type ProviderChunkDeferral,
} from "./provider-chunk-clock";
import { sharedProviderHostRequest } from "./shared-provider-host";
import { Effect, FiberRef, Schedule } from "effect";
import { parseRetryAfterMs } from "./provider-http-client";
import { readIPullUPullResponseText } from "./ipullupull-response-text";
import { randomBytes } from "node:crypto";
import { iisBrowsePath, iisOwnedUrl } from "./urgiis-catalog";
import { BodyCheck } from "./provider-body";
import { ProviderFailure } from "./provider-failure";
import { validationRejectionKind } from "./ingestion-validation";
import { UrgiisReceiptUnavailable } from "./urgiis-ordinary";
import { fetchCrawlDocument } from "./crawl-traffic";
import type { UrgiisTenant } from "./urgiis-tenant";
import { urgiisWireUrl } from "./urgiis-model-route";
import {
  BROWSER_REQUEST_TIMEOUT_MS,
  DocumentTransport,
  type BrowserSessions,
  type DocumentResponse,
  type LazyDocumentTransport,
} from "./document-transport";
import { boatReader, BoatReaderError, type BoatReader } from "./boat-reader";
import {
  URGIIS_CHALLENGE_READER,
  type UrgiisChallengeReader,
} from "./browser-providers";
import { browserUseBackup } from "./backup-yard-browser";
import { KernelUsage } from "./kernel-usage";
import {
  kernelYardReader,
  YardReaderDeferred,
  YardReaderStopped,
} from "./kernel-yard-reader";
import { Config, Database } from "./context";
import {
  BrowserProfiles,
  type BrowserProfile,
  type CrawlSessionState,
} from "./browser-profiles";
import { IngestionProxy } from "./ingestion-proxy";
import { URGIIS_TENANTS } from "./urgiis-configuration";

export type UrgiisError = {
  tag: "UrgiisError";
  operation: string;
  message: string;
  /** Set when a retry of this failed read could not get a shared host turn
   * or browser session within the chunk, so fewer attempts than usual ran. */
  retryDeferred?: ProviderChunkDeferral;
  /** The body fault behind this failed read: cut off, oversize or not UTF-8.
   * An enforced oversize body carries its transient rejection mark here, so
   * the read ends without client retries; the connector then handles it as
   * any failed read of this tenant's page. */
  cause?: ProviderFailure;
} & (
  | { kind: "failure" }
  | { kind: "receipt" }
  | { kind: "identity" }
  /** Cloudflare served the page incomplete from its cache and it could not be
   * read past the cache: the cache-busted reread was cached too, or the
   * tenant has no verification cookie to bypass it. Not retried: the same
   * copy would be served again, spending shared host turns. */
  | { kind: "cached" }
  /** The site answered HTTP 404 or 410: it has no such page. */
  | { kind: "missing" }
  /** A Boat-transport tenant's opening initial page hit a `/read` timeout
   * (HTTP 504, `X-Boat-Error-Kind: timeout`, or request timeout). Fails fast
   * without client or multi-chunk retries so stalled challenges do not burn
   * proxy traffic. */
  | { kind: "boat-timeout" }
  /** A Boat-transport tenant's opening initial page hit a generic `/read` HTTP
   * 502 browser/proxy error (`X-Boat-Error-Kind: browser`). Skips in-chunk
   * client retries so it stays bounded, while the connector allows one next-chunk
   * retry instead of letting a single shared browser crash trip the breaker. */
  | { kind: "boat-browser" }
  | {
      kind: "blocked";
      status: 403 | 429;
      retryAfterMs: number;
      /** True when the challenge reader already stopped this host for the UTC
       * day (for example, Kernel's daily replacement cap or spending cap), so
       * retrying across chunks cannot recover it. */
      readerStopped?: true;
    }
);

/** Scoped by `crawlUrgiisTenants` around each `readPage` call so `readUrgiisPage`
 * and `streamUrgiisRun` know whether an owner-path read is the opening initial
 * page (`true`) or a closing owner reread (`false`), even through 2-argument
 * `readPage` wrappers. When unset (direct unit calls), falls back to path. */
export const urgiisInitialOpeningRead = FiberRef.unsafeMake<
  boolean | undefined
>(undefined);

export interface UrgiisBoatReadBudget {
  /** Lifecycle of the current Boat read:
   * - `"unmanaged"`: non-Boat read or custom stub `readPage`
   * - `"before-read"`: inside `service.ready()` or waiting before `/read` starts
   * - `"queued"`: waiting in a shared browser open queue before contacting the yard
   * - `"reading"`: `service.read()` has started contacting the yard
   */
  phase: "unmanaged" | "before-read" | "queued" | "reading";
  /** Checked after `service.ready()` resolves and before `/read` starts on an
   * opening Boat read. Returns `false` when too little chunk budget remains so
   * the read defers cleanly to the next chunk instead of being cut off at the
   * chunk limit. */
  readonly canStartOpeningRead?: (
    tenant: UrgiisTenant,
  ) => Effect.Effect<boolean>;
}

export const urgiisBoatReadBudget =
  FiberRef.unsafeMake<UrgiisBoatReadBudget | null>(null);

function classifyBoatInitialReadCause(
  cause: unknown,
  timedOut: boolean,
): "boat-timeout" | "boat-browser" | "blocked" | null {
  if (timedOut) return "boat-timeout";
  if (
    cause instanceof DOMException &&
    (cause.name === "TimeoutError" || cause.name === "AbortError")
  ) {
    return "boat-timeout";
  }
  if (cause instanceof BoatReaderError) {
    // Only `/read` failures classify here; machine wake (`ready()`) errors
    // stay plain retryable failures and never trip the Boat circuit breaker.
    if (cause.operation !== "read") return null;
    if (cause.reason === "challenge") return "blocked";
    if (cause.reason === "timeout" || cause.status === 504) {
      return "boat-timeout";
    }
    if (cause.reason === "browser" || cause.status === 502) {
      return "boat-browser";
    }
    if (/timed?\s*out/i.test(cause.message)) return "boat-timeout";
    return null;
  }
  if (cause instanceof Error && /timed?\s*out/i.test(cause.message)) {
    return "boat-timeout";
  }
  return null;
}

/** True when a Boat tenant's opening initial page failed due to a Cloudflare
 * block (without Retry-After) or a `/read` timeout. Never matches plain
 * `kind: "failure"` errors such as Boat machine wake errors. */
export function isBoatInitialPageFailure(error: UrgiisError): boolean {
  if (error.kind === "blocked") return error.retryAfterMs <= 0;
  return error.kind === "boat-timeout";
}
export const urgiisError = (
  operation: string,
  cause: unknown,
): UrgiisError => ({
  tag: "UrgiisError",
  kind: cause instanceof IisSupplierIdentityError ? "identity" : "failure",
  operation,
  message: `URG IIS ${operation}: ${cause instanceof Error ? cause.message : String(cause)}. Prior inventory is preserved; inspect the saved response or resume the last validated checkpoint.`,
  ...(cause instanceof ProviderFailure ? { cause } : {}),
});
const BLOCKED_BODY_PREFIX_BYTES = 500;
const describeCause = (cause: unknown) =>
  cause instanceof Error ? cause.message : String(cause);
/** Shows whether a CDN rule or the origin refused a blocked request, using
 * only headers and a bounded prefix of the body already sent. Never rejects:
 * a body that cannot be read is reported in the evidence instead. */
async function blockedResponseEvidence(
  response: DocumentResponse,
): Promise<string> {
  const headers = ["server", "cf-ray", "cf-mitigated"]
    .map((name) => `${name}=${response.headers.get(name) ?? "absent"}`)
    .join(", ");
  const reader = response.body?.getReader();
  if (!reader) return `${headers}; body: none`;
  let body: string;
  try {
    const chunks: Uint8Array[] = [];
    let length = 0;
    while (length < BLOCKED_BODY_PREFIX_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      length += value.byteLength;
    }
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    body = JSON.stringify(
      new TextDecoder()
        .decode(bytes.subarray(0, BLOCKED_BODY_PREFIX_BYTES))
        .replace(/\s+/g, " ")
        .trim(),
    );
  } catch (cause) {
    body = `unreadable (${describeCause(cause)})`;
  }
  const cancelled = await reader.cancel().then(
    () => "",
    (cause: unknown) => `; body cancel failed (${describeCause(cause)})`,
  );
  return `${headers}; body prefix: ${body}${cancelled}`;
}
/** One gate per yard, so yards are read side by side while each yard's own
 * requests stay serial and paced. Browser reads share one session, and so one
 * gate. */
const gates = new Map<string, Effect.Semaphore>();
const serialGate = (tenant: UrgiisTenant, reader: UrgiisReader) => {
  const key = reader.kind === "browser" ? "browser" : tenant.origin;
  const gate = gates.get(key) ?? Effect.unsafeMakeSemaphore(1);
  gates.set(key, gate);
  return gate;
};
/** Cloudflare statuses that serve a stored copy instead of the origin. */
const CLOUDFLARE_CACHED = /^(hit|stale|updating|revalidated)$/i;
/** The stored copy's Cloudflare status, or null for an origin response. */
const cloudflareCopy = (response: DocumentResponse) => {
  const status = response.headers.get("cf-cache-status")?.trim() ?? null;
  return status !== null && CLOUDFLARE_CACHED.test(status) ? status : null;
};
/**
 * URG tenants' Cloudflare cache rule stores query-less parts pages for hours,
 * including a render the origin cut off. Norb's served `/parts/ACURA` that way
 * on November 25 and 26, 2026: 67,462 bytes ending mid-page after a 10.7 s
 * render, cached since 11:14 UTC. A query string misses that rule when the
 * request carries `urg_hv=1`, and the plugin does not reflect it into links.
 */
const cacheBustUrl = (requestUrl: string) =>
  requestUrl +
  (requestUrl.includes("?") ? "&" : "?") +
  "cb=" +
  randomBytes(8).toString("hex");
export const URGIIS_MAX_BODY_BYTES = 4 * 1024 * 1024;

/** One native document request, as `fetchCrawlDocument` sends it. */
export type UrgiisDocument = (
  url: string,
  init: RequestInit,
  yard?: string,
  proxy?: string,
) => Promise<DocumentResponse>;

/** How a tenant's pages are sent: natively through `document`, or through a
 * browser session that is leased before the request's shared host turn and
 * opened inside it on first use. */
export type UrgiisReader =
  | {
      readonly kind: "native";
      readonly document: UrgiisDocument;
      /** The browser identity of a rotated proxy session. */
      readonly profile?: BrowserProfile;
    }
  | { readonly kind: "browser"; readonly transport: LazyDocumentTransport }
  | { readonly kind: "boat"; readonly reader: BoatReader | null };

type UrgiisSend = (
  target: string,
  init: { signal: AbortSignal; headers: Record<string, string> },
) => Promise<DocumentResponse>;

export function readUrgiisPage(
  url: string,
  tenant: UrgiisTenant,
  reader: UrgiisReader = { kind: "native", document: fetchCrawlDocument },
) {
  const owned = iisOwnedUrl(url, tenant);
  if (
    !owned ||
    (![tenant.ownerPath, tenant.makesPath, tenant.arrivalsPath].includes(
      owned.pathname,
    ) &&
      !iisBrowsePath(url, 1, tenant) &&
      !iisBrowsePath(url, 2, tenant) &&
      // Car detail pages: seller evidence, or a failed model's recheck.
      !iisBrowsePath(url, 4, tenant))
  )
    return Effect.fail(
      urgiisError(
        "request destination",
        "URL is outside the qualified native graph: " + url,
      ),
    );
  // Some WordPress filters reject literal parentheses in native model slugs.
  // Encode them for HTTP while retaining the published graph and checkpoints.
  const requestUrl = urgiisWireUrl(owned.pathname, tenant);
  return Effect.gen(function* () {
    const openingOverride = yield* FiberRef.get(urgiisInitialOpeningRead);
    const boatBudget = yield* FiberRef.get(urgiisBoatReadBudget);
    const isBoatInitialPage =
      reader.kind === "boat" &&
      (openingOverride ?? owned.pathname === tenant.ownerPath);
    // Resolved inside each request's shared host turn, so a browser session
    // opens only inside one. Session failures other than a deferral are this
    // tenant's failed read.
    const yard =
      tenant.attribution.kind === "seller" ? undefined : tenant.yard.code;
    const boat = (source: {
      readonly reader: BoatReader | null;
    }): Effect.Effect<BoatReader, UrgiisError> =>
      source.reader === null
        ? Effect.fail(
            urgiisError(
              "boat reader " + url,
              "The reader chosen in URGIIS_CHALLENGE_READER is not configured: Kernel needs KERNEL_API_KEY; Boat needs BOAT_API_KEY, BOAT_READER_SANDBOX_ID, BOAT_READER_TOKEN and INGESTION_PROXY_URL",
            ),
          )
        : Effect.succeed(source.reader);
    const managesTimeout =
      reader.kind === "boat" && reader.reader?.managesReadTimeout === true;
    const open: Effect.Effect<UrgiisSend, UrgiisError | ProviderChunkDeferral> =
      reader.kind === "native"
        ? Effect.succeed((target, init) =>
            reader.document(target, { ...init, redirect: "manual" }, yard),
          )
        : reader.kind === "boat"
          ? boat(reader).pipe(
              Effect.map(
                (service): UrgiisSend =>
                  (target, { signal }) => {
                    if (boatBudget !== null && !service.managesReadTimeout) {
                      boatBudget.phase = "reading";
                    }
                    return service.read(
                      target,
                      tenant.origin + tenant.makesPath,
                      {
                        signal,
                        timeoutMs: tenant.requestTimeoutMs,
                        pacingMs: tenant.pacingMs,
                        ...(boatBudget !== null && service.managesReadTimeout
                          ? {
                              onPhase: (phase) => {
                                boatBudget.phase = phase;
                              },
                            }
                          : {}),
                      },
                    );
                  },
              ),
            )
          : reader.transport.open.pipe(
              Effect.map(
                (transport): UrgiisSend =>
                  (target, init) =>
                    transport(target, init),
              ),
              ProviderChunkClock.wrapFailure((cause) =>
                urgiisError("browser session " + url, cause),
              ),
            );
    /** One read of `target`. A cache-busted read must reach the origin. */
    const read = (target: string, busted: boolean) => {
      const request = Effect.flatMap(open, (send) => {
        let requestTimeout: AbortSignal | undefined;
        return Effect.tryPromise({
          try: async (signal) => {
            const timeout = managesTimeout
              ? undefined
              : AbortSignal.timeout(tenant.requestTimeoutMs);
            requestTimeout = timeout;
            const combined = timeout
              ? AbortSignal.any([signal, timeout])
              : signal;
            const headers =
              tenant.transport === "proxy"
                ? BrowserProfiles.documentHeaders(
                    (reader.kind === "native" ? reader.profile : undefined) ??
                      BrowserProfiles.current(),
                    {
                      referer: tenant.origin + "/",
                      fetchSite: "same-origin",
                      cookie: tenant.cookie ?? undefined,
                    },
                  )
                : {
                    "User-Agent":
                      tenant.userAgent === "firefox"
                        ? "Mozilla/5.0 (X11; Linux x86_64; rv:157.0) Gecko/20100101 Firefox/157.0"
                        : "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",
                    Accept:
                      "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
                    Referer: tenant.origin + "/",
                    "Sec-Fetch-Dest": "document",
                    "Sec-Fetch-Mode": "navigate",
                    "Sec-Fetch-Site": "same-origin",
                    "Accept-Language": "en-US,en;q=0.9",
                    ...(tenant.cookie ? { Cookie: tenant.cookie } : {}),
                  };
            const response = await send(target, {
              signal: combined,
              headers,
            });
            return { response, signal: combined };
          },
          catch: (cause): UrgiisError | ProviderChunkDeferral => {
            // Kernel has no room for a browser now: nothing was requested.
            if (ProviderChunkClock.isDeferral(cause)) return cause;
            if (cause instanceof YardReaderDeferred) {
              return new ProviderTurnDeferred({
                host: tenant.origin,
                stage: "allowance",
                elapsedMs: 0,
                queuedMs: 0,
              });
            }
            if (cause instanceof UrgiisReceiptUnavailable) {
              return {
                ...urgiisError("ordinary receipt " + url, cause),
                kind: "receipt",
              };
            }
            const base = urgiisError("request/body " + url, cause);
            if (cause instanceof YardReaderStopped) {
              return {
                ...base,
                kind: "blocked",
                status: 403,
                retryAfterMs: 0,
                readerStopped: true,
              };
            }
            if (!isBoatInitialPage) return base;
            const classified = classifyBoatInitialReadCause(
              cause,
              requestTimeout?.aborted === true,
            );
            if (classified === "blocked") {
              return {
                ...base,
                kind: "blocked",
                status: 403,
                retryAfterMs: 0,
              };
            }
            return classified !== null ? { ...base, kind: classified } : base;
          },
        }).pipe(
          Effect.flatMap(({ response, signal }) =>
            Effect.gen(function* () {
              const contentType =
                response.headers
                  .get("content-type")
                  ?.split(";")[0]
                  ?.trim()
                  .toLowerCase() ?? null;
              const copy = cloudflareCopy(response);
              // Cloudflare also stores an origin's empty 200 with no content type
              // (Eagle's owner page on December 9 and 10, 2026). Its body is never
              // read: like a truncated copy, it is reread past the cache below.
              const untypedCopy =
                contentType === null &&
                copy !== null &&
                !busted &&
                tenant.cookie !== null;
              const invalid =
                response.status !== 200 ||
                response.redirected ||
                (response.url && response.url !== target) ||
                response.headers.has("content-range") ||
                (contentType !== "text/html" && !untypedCopy);
              if (
                invalid &&
                (response.status === 403 || response.status === 429)
              ) {
                const evidence = yield* Effect.promise(() =>
                  blockedResponseEvidence(response),
                );
                const retryAfterMs = parseRetryAfterMs(
                  response.headers.get("Retry-After"),
                  Date.now(),
                );
                const error: UrgiisError = {
                  tag: "UrgiisError",
                  kind: "blocked",
                  operation: "request/body " + url,
                  status: response.status,
                  retryAfterMs,
                  message: `URG IIS ${tenant.code} returned HTTP${response.status} at ${url}; stopping this tenant without further requests. Retry-After: ${response.headers.get("Retry-After") ?? "not provided"}. Response: ${evidence}. A supplied Retry-After pauses this frontier; without one only this tenant stops. Prior inventory is preserved.`,
                };
                return yield* Effect.fail(error);
              }
              if (invalid) {
                yield* Effect.tryPromise({
                  try: async () => {
                    await response.body?.cancel();
                  },
                  catch: (cause) =>
                    urgiisError("cancel response " + url, cause),
                });
                const failure = urgiisError(
                  "request/body " + url,
                  `Expected complete HTTP200 text/html; received HTTP${response.status} with content-type ${contentType ?? "absent"} (cf-cache-status ${response.headers.get("cf-cache-status") ?? "absent"})`,
                );
                const boatErrorKind = response.headers
                  .get("x-boat-error-kind")
                  ?.trim()
                  .toLowerCase();
                return yield* Effect.fail<UrgiisError>(
                  response.status === 404 || response.status === 410
                    ? { ...failure, kind: "missing" }
                    : isBoatInitialPage && response.status === 504
                      ? { ...failure, kind: "boat-timeout" }
                      : isBoatInitialPage && response.status === 502
                        ? boatErrorKind === "timeout"
                          ? { ...failure, kind: "boat-timeout" }
                          : boatErrorKind === "challenge"
                            ? {
                                ...failure,
                                kind: "blocked",
                                status: 403,
                                retryAfterMs: 0,
                              }
                            : { ...failure, kind: "boat-browser" }
                        : failure,
                );
              }
              if (untypedCopy) {
                yield* Effect.promise(() =>
                  (response.body?.cancel() ?? Promise.resolve()).catch(
                    () => undefined,
                  ),
                );
                return { text: "", copy };
              }
              if (busted && copy !== null) {
                yield* Effect.promise(() =>
                  (response.body?.cancel() ?? Promise.resolve()).catch(
                    () => undefined,
                  ),
                );
                const error: UrgiisError = {
                  ...urgiisError(
                    "cache-busted reread " + target,
                    `Cloudflare served the page truncated from its cache, and the reread with a unique cache-busting query string was served from its cache too (cf-cache-status ${copy}), so the complete page could not be read. Re-verify that a query string with the urg_hv cookie still misses the tenant's cache rule`,
                  ),
                  kind: "cached",
                };
                return yield* Effect.fail(error);
              }
              // The document grammar is checked after the cache-bust decision
              // below, so a truncated cached copy can still be reread.
              const text = yield* Effect.tryPromise({
                try: (bodySignal) =>
                  readIPullUPullResponseText(
                    response,
                    "URG IIS " + url,
                    AbortSignal.any([signal, bodySignal]),
                    URGIIS_MAX_BODY_BYTES,
                    BodyCheck.enforce("text"),
                  ),
                catch: (cause) => urgiisError("request/body " + url, cause),
              });
              return { text, copy };
            }),
          ),
        );
      });
      // Each attempt takes its own shared host turn, so client pacing and retry
      // backoff run after the lease is released. A deferred turn or browser
      // session sent no request: it is neither a provider failure nor retried.
      // Boat and Kernel readers already enforce per-origin `pacingMs` before
      // every request, so skipping the trailing sleep here avoids idling a
      // billed browser after the last page of each chunk.
      return serialGate(tenant, reader).withPermits(1)(
        request.pipe(
          sharedProviderHostRequest(url),
          Effect.mapError((cause) =>
            ProviderChunkClock.isDeferral(cause)
              ? cause
              : cause instanceof Error
                ? urgiisError("shared host " + url, cause)
                : cause,
          ),
          Effect.ensuring(
            reader.kind === "boat"
              ? Effect.void
              : Effect.sleep(tenant.pacingMs),
          ),
        ),
      );
    };
    // An incomplete document is a failed read, handled as the connector
    // handles any failed read, never a parse rejection. An origin render is
    // retried below; a cached copy (`copy` non-null) would be served again.
    const complete = (text: string, target: string, copy: string | null) => {
      const checked = BodyCheck.verify(
        BodyCheck.enforce("document"),
        text,
        "URG IIS " + target,
        target,
      );
      if (typeof checked === "string") return Effect.succeed(checked);
      const error = urgiisError("request/body " + target, checked);
      return Effect.fail<UrgiisError>(
        copy === null ? error : { ...error, kind: "cached" },
      );
    };
    // A truncated page from Cloudflare's cache is reread once past it. Only
    // tenants with the verification cookie can miss the cache rule; without it
    // a query string gets the cookie interstitial. A reread the origin
    // truncated too fails like any incomplete page.
    const attempt = Effect.suspend(() =>
      read(requestUrl, false).pipe(
        Effect.flatMap(({ text, copy }) => {
          if (
            copy === null ||
            tenant.cookie === null ||
            BodyCheck.documentComplete(text)
          )
            return complete(text, requestUrl, copy);
          const busted = cacheBustUrl(requestUrl);
          return read(busted, true).pipe(
            Effect.flatMap((reread) =>
              complete(reread.text, busted, reread.copy),
            ),
          );
        }),
      ),
    );
    // A browser session's lease is taken before the first shared host turn, so
    // no turn holder waits for it; later reads find it held.
    const lease =
      reader.kind === "native"
        ? Effect.void
        : reader.kind === "boat"
          ? // Waking the machine takes longer than a page, so it happens before
            // the first shared host turn and outside the page's deadline. Wake
            // failures are always plain retryable errors, never `boat-timeout`.
            boat(reader).pipe(
              Effect.flatMap((service) =>
                Effect.gen(function* () {
                  if (boatBudget !== null) boatBudget.phase = "before-read";
                  yield* Effect.tryPromise({
                    try: () => service.ready(),
                    catch: (cause): UrgiisError =>
                      urgiisError("boat reader " + url, cause),
                  });
                  if (
                    isBoatInitialPage &&
                    boatBudget?.canStartOpeningRead !== undefined
                  ) {
                    const fits = yield* boatBudget.canStartOpeningRead(tenant);
                    if (!fits) {
                      return yield* Effect.flip(
                        ProviderChunkClock.deferred(tenant.origin, "allowance"),
                      );
                    }
                  }
                }),
              ),
            )
          : reader.transport.lease.pipe(
              ProviderChunkClock.wrapFailure((cause) =>
                urgiisError("browser session lease " + url, cause),
              ),
            );
    // A retry that cannot get its turn in this chunk ends the read with the
    // failure it is retrying, marked with that deferral, so the connector can
    // still apply its failed-model handling instead of deferring onto the same
    // failing page every chunk.
    const retried = Effect.suspend(() => {
      let failure: UrgiisError | null = null;
      return attempt.pipe(
        Effect.tapError((error) =>
          Effect.sync(() => {
            if (!ProviderChunkClock.isDeferral(error)) failure = error;
          }),
        ),
        Effect.retry({
          schedule: Schedule.exponential("4 seconds").pipe(
            Schedule.intersect(Schedule.recurs(2)),
          ),
          // A rejection (an enforced oversize body) would be read again whole.
          while: (error) =>
            !ProviderChunkClock.isDeferral(error) &&
            error.kind !== "blocked" &&
            error.kind !== "boat-timeout" &&
            error.kind !== "boat-browser" &&
            error.kind !== "receipt" &&
            error.kind !== "cached" &&
            validationRejectionKind(error) === null,
        }),
        Effect.catchAll((error) =>
          Effect.fail(
            ProviderChunkClock.isDeferral(error) && failure !== null
              ? { ...failure, retryDeferred: error }
              : error,
          ),
        ),
      );
    });
    return yield* Effect.zipRight(lease, retried);
  });
}

/** Past every tenant's own request deadline, so each tenant's client keeps
 * classifying a slow page; this only bounds the browser's own wait. */
const URGIIS_BROWSER_TIMEOUT_MS = Math.max(
  BROWSER_REQUEST_TIMEOUT_MS,
  ...URGIIS_TENANTS.map((tenant) => tenant.requestTimeoutMs),
);

/** Where a browser-transport URG tenant's chunk lands on a new origin before
 * its first document: Cloudflare's edge answers it without reaching the site.
 * URG's plugin answers top-level navigations under `/parts/` without a
 * same-origin Referer with HTTP 429 (`x-urg-check: parts`, an inline script
 * that immediately self-navigates), while same-origin in-page fetches from
 * this landing carry the origin's Referer and return HTTP 200. */
export const urgiisBrowserLanding = (origin: string) =>
  origin + "/cdn-cgi/trace";

/** New proxy addresses tried for one page, and for one tenant in one chunk,
 * when a residential address is refused with HTTP 403. */
export const URGIIS_PROXY_ROTATIONS_PER_PAGE = 2;
export const URGIIS_PROXY_ROTATIONS_PER_CHUNK = 4;

/**
 * Reads a "proxy" tenant's pages through sticky Evomi sessions. One refused
 * address is not a blocked yard: Ace St. Paul lost its whole run that way on
 * December 25, 2026, while four other addresses read the same pages. So a 403
 * without Retry-After moves that tenant to a new session and browser identity
 * and reads the page again. The yard's own gate still paces every attempt. A
 * page refused by every address tried stops the tenant as before.
 */
function rotatingProxyReader(
  document: UrgiisDocument,
  proxyUrl: string,
  createSession: () => CrawlSessionState,
) {
  const canRotate = IngestionProxy.isEvomiProxy(proxyUrl);
  const active = new Map<
    string,
    { readonly session: CrawlSessionState; readonly rotations: number }
  >();
  const read = (
    url: string,
    tenant: UrgiisTenant,
    pageRotations: number,
  ): ReturnType<typeof readUrgiisPage> =>
    Effect.suspend(() => {
      const session = active.get(tenant.code)?.session;
      const proxy = session
        ? IngestionProxy.withStickySession(proxyUrl, session.sessionId)
        : proxyUrl;
      return readUrgiisPage(url, tenant, {
        kind: "native",
        document: (target, init, yard) => document(target, init, yard, proxy),
        profile: session?.profile,
      });
    }).pipe(
      Effect.catchAll((error) => {
        const rotations = active.get(tenant.code)?.rotations ?? 0;
        if (
          ProviderChunkClock.isDeferral(error) ||
          error.kind !== "blocked" ||
          error.status !== 403 ||
          error.retryAfterMs > 0 ||
          !canRotate ||
          pageRotations >= URGIIS_PROXY_ROTATIONS_PER_PAGE ||
          rotations >= URGIIS_PROXY_ROTATIONS_PER_CHUNK
        )
          return Effect.fail(error);
        active.set(tenant.code, {
          session: createSession(),
          rotations: rotations + 1,
        });
        return Effect.logWarning(
          `URG IIS ${tenant.code} refused a proxy address with HTTP 403 at ${url}; trying a new one (${pageRotations + 1}/${URGIIS_PROXY_ROTATIONS_PER_PAGE})`,
        ).pipe(Effect.zipRight(read(url, tenant, pageRotations + 1)));
      }),
    );
  return (url: string, tenant: UrgiisTenant) => read(url, tenant, 0);
}

/**
 * The page reader for one chunk, for the enclosing scope.
 * - Tenants whose `transport` is "proxy" route natively through `proxyUrl`
 *   when configured (zero remote browser sessions) and fall back to the shared
 *   browser session only when `proxyUrl` is unset. A refused address is
 *   replaced (`rotatingProxyReader`).
 * - Tenants whose `transport` is "browser" share one session from `sessions`:
 *   its lease is taken before such a read's shared host turn and the session
 *   opens inside it, so a chunk that reads no such tenant holds neither, and
 *   the scope stops the session, then releases the lease.
 * - Tenants whose `transport` is "boat" are read through `boat`, the reader
 *   chosen in `URGIIS_CHALLENGE_READER`.
 * - Every other tenant is read directly through `document` with no proxy.
 */
export function urgiisPageReader(
  sessions: BrowserSessions,
  document: UrgiisDocument = fetchCrawlDocument,
  proxyUrl?: string,
  boat: BoatReader | null = null,
  createSession: () => CrawlSessionState = BrowserProfiles.createSession,
) {
  const trimmedProxy = proxyUrl?.trim() || undefined;
  const proxied = trimmedProxy
    ? rotatingProxyReader(document, trimmedProxy, createSession)
    : null;
  return DocumentTransport.acquireBrowser(
    sessions,
    { fetchAfter: urgiisBrowserLanding },
    URGIIS_BROWSER_TIMEOUT_MS,
  ).pipe(
    Effect.map((transport) => (url: string, tenant: UrgiisTenant) => {
      if (tenant.transport === "boat")
        return readUrgiisPage(url, tenant, { kind: "boat", reader: boat });
      if (tenant.transport === "proxy") {
        return proxied
          ? proxied(url, tenant)
          : readUrgiisPage(url, tenant, { kind: "browser", transport });
      }
      return readUrgiisPage(
        url,
        tenant,
        tenant.transport === "browser"
          ? { kind: "browser", transport }
          : { kind: "native", document },
      );
    }),
  );
}

/** URG's browser sessions from its provider in `BROWSER_PROVIDERS`, metered
 * against URG's Kernel caps in `Database` when that is Kernel. Pages load no
 * subresources. */
export const urgiisSessions = Effect.gen(function* () {
  return DocumentTransport.meteredSourceSessions(
    "urgiis",
    yield* Config,
    yield* Database,
    "none",
  );
});

/**
 * One chunk's reader for the yards behind a Cloudflare check, or null when the
 * chosen one is not configured. The Kernel reader spends from URG's Kernel caps
 * and settles its spend when the scope ends.
 */
export const urgiisChallengeReader = (
  choice: UrgiisChallengeReader = URGIIS_CHALLENGE_READER,
) =>
  Effect.gen(function* () {
    const config = yield* Config;
    if (choice === "boat")
      return config.boatReader ? boatReader(config.boatReader) : null;
    const apiKey = config.kernelApiKey;
    if (!apiKey) return null;
    const ledger = KernelUsage.store(yield* Database);
    return yield* Effect.acquireRelease(
      Effect.sync(() =>
        kernelYardReader({
          apiKey,
          ledger,
          backup: config.browserUseApiKey
            ? browserUseBackup(config.browserUseApiKey)
            : null,
          spent: async (now) => {
            const cap = await KernelUsage.capReached(ledger, "urgiis", now);
            return cap === null
              ? null
              : `URG's ${cap.cap} Kernel cap of $${cap.budgetUsd.toFixed(2)} is spent`;
          },
        }),
      ),
      (reader) =>
        Effect.promise(() => reader.settle()).pipe(
          Effect.catchAllCause((cause) =>
            Effect.logError("The Kernel yard reader could not settle", cause),
          ),
        ),
    );
  });
