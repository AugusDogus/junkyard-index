import { Effect, Either } from "effect";
import {
  BrowserProfiles,
  type BrowserProfile,
  type CrawlSessionState,
} from "./browser-profiles";
import {
  readBoundedResponseText,
  type ResponseTextDecoding,
} from "./ipullupull-response-text";
import { heavyTruckPartsHostSlot } from "./heavytruckparts-host-slot";
import { heavyTruckPartsHtmlDiagnostics } from "./heavytruckparts-html";
import { IngestionProxy } from "./ingestion-proxy";
import { BodyCheck } from "./provider-body";
import {
  fetchProviderBody,
  type ProviderRequestGate,
} from "./provider-http-client";

// HTP pages declare UTF-8 but carry stray windows-1252 bytes, such as 0xD7 in
// Crest's "4x4" description. Completeness rests on the census guards, not on
// rejecting a malformed character. Dutcher and C&S stay strict.
export const HTP_TEXT_DECODING: ResponseTextDecoding = "utf-8-replace";
/** Bounded per-request retries when a sticky Evomi proxy peer hits HTTP 403
 * (without Retry-After) or an HTTP 200 "Client Challenge" JS interstitial. */
export const HTP_PROXY_MAX_RETRIES_PER_REQUEST = 2;
/** Bounded per-chunk Evomi sticky-session rotations across all pages. */
export const HTP_PROXY_MAX_ROTATIONS_PER_CHUNK = 4;
const CLIENT_CHALLENGE_MAX_BYTES = 16 * 1024;
const CLIENT_CHALLENGE_TITLE_RE =
  /<title\b[^>]*>\s*Client Challenge\s*<\/title>/i;

// All three sources share this local gate and the deployed Redis host lease.
const serial = Effect.runSync(Effect.makeSemaphore(1));
export const heavyTruckPartsRequestGate: ProviderRequestGate = (request) =>
  serial.withPermits(1)(request);
const RESPONSE_DIAGNOSTIC_HEADERS = [
  "location",
  "server",
  "via",
  "cf-ray",
  "cf-mitigated",
  "x-sucuri-id",
  "x-sucuri-block",
  "x-varnish",
  "content-type",
] as const;
const RESPONSE_DIAGNOSTIC_HEADER_MAX_CHARS = 200;

export interface HeavyTruckPartsProxySession {
  readonly activeProxyUrl: () => string | undefined;
  readonly currentProfile: () => BrowserProfile;
  readonly canRotate: () => boolean;
  readonly rotate: () => boolean;
}

export interface HeavyTruckPartsProxySessionOptions {
  readonly proxy?: string;
  readonly maxChunkRotations?: number;
  readonly createSession?: () => CrawlSessionState;
}

export interface HeavyTruckPartsFetchOptions {
  readonly proxy?: string;
  readonly proxySession?: HeavyTruckPartsProxySession;
  readonly createSession?: () => CrawlSessionState;
}

class HeavyTruckPartsHttpStatusError extends Error {
  readonly status: number;
  readonly redirected: boolean;
  readonly hasRetryAfter: boolean;

  constructor(
    status: number,
    redirected: boolean,
    hasRetryAfter: boolean,
    diagnostics: string,
  ) {
    super(
      `Expected complete unredirected HTML HTTP 200, received ${status}${diagnostics}`,
    );
    this.name = "HeavyTruckPartsHttpStatusError";
    this.status = status;
    this.redirected = redirected;
    this.hasRetryAfter = hasRetryAfter;
  }
}

class HeavyTruckPartsChallengeError extends Error {
  constructor(raw: string) {
    super(
      `Expected complete HTML page, received HTTP 200 Client Challenge (${heavyTruckPartsHtmlDiagnostics(raw)})`,
    );
    this.name = "HeavyTruckPartsChallengeError";
  }
}

function isClientChallengeHtml(raw: string): boolean {
  return (
    Buffer.byteLength(raw) <= CLIENT_CHALLENGE_MAX_BYTES &&
    CLIENT_CHALLENGE_TITLE_RE.test(raw)
  );
}

function isRotatableProxyFailure(error: unknown): boolean {
  if (error instanceof HeavyTruckPartsChallengeError) return true;
  return (
    error instanceof HeavyTruckPartsHttpStatusError &&
    error.status === 403 &&
    !error.redirected &&
    !error.hasRetryAfter
  );
}

/**
 * Chunk-scoped sticky Evomi residential proxy session paired with a coherent
 * browser profile. When `INGESTION_PROXY_URL` is unset, stays in direct mode
 * (`activeProxyUrl() === undefined`, `canRotate() === false`). Non-Evomi
 * proxies route requests and redact errors without rotating.
 */
export function createHeavyTruckPartsProxySession(
  options: HeavyTruckPartsProxySessionOptions = {},
): HeavyTruckPartsProxySession {
  const rawBase =
    options.proxy !== undefined ? options.proxy : IngestionProxy.fromEnv();
  const baseProxyUrl = rawBase?.trim() || undefined;
  const evomi = IngestionProxy.isEvomiProxy(baseProxyUrl);
  const maxChunkRotations = Math.max(
    0,
    options.maxChunkRotations ?? HTP_PROXY_MAX_ROTATIONS_PER_CHUNK,
  );
  const createSession = options.createSession ?? BrowserProfiles.createSession;
  let sessionId = BrowserProfiles.currentSessionId();
  let profile = BrowserProfiles.current();
  let currentProxyUrl = evomi
    ? IngestionProxy.withStickySession(baseProxyUrl, sessionId)
    : baseProxyUrl;
  let rotationsUsed = 0;

  return {
    activeProxyUrl: () => currentProxyUrl,
    currentProfile: () => profile,
    canRotate: () => evomi && rotationsUsed < maxChunkRotations,
    rotate: () => {
      if (!evomi || !baseProxyUrl || rotationsUsed >= maxChunkRotations) {
        return false;
      }
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const candidate = createSession();
        const candidateUrl = IngestionProxy.withStickySession(
          baseProxyUrl,
          candidate.sessionId,
        );
        if (
          candidate.sessionId !== sessionId &&
          candidateUrl !== undefined &&
          candidateUrl !== currentProxyUrl
        ) {
          rotationsUsed += 1;
          sessionId = candidate.sessionId;
          profile = candidate.profile;
          currentProxyUrl = candidateUrl;
          return true;
        }
      }
      return false;
    },
  };
}

function responseDiagnostics(response: Response): string {
  const parts: string[] = [];
  for (const name of RESPONSE_DIAGNOSTIC_HEADERS) {
    const value = response.headers
      .get(name)
      ?.replace(/\s+/g, " ")
      .trim()
      .slice(0, RESPONSE_DIAGNOSTIC_HEADER_MAX_CHARS);
    if (value) parts.push(`${name}=${value}`);
  }
  return parts.length > 0 ? ` (${parts.join(", ")})` : "";
}

export function fetchHeavyTruckPartsPage(
  url: string,
  gate: ProviderRequestGate,
  label: string,
  decoding: ResponseTextDecoding,
  yard?: string,
  options: HeavyTruckPartsFetchOptions = {},
) {
  const session =
    options.proxySession ??
    createHeavyTruckPartsProxySession({
      proxy: options.proxy,
      createSession: options.createSession,
    });
  const origin = new URL(url).origin;

  const singleAttempt = heavyTruckPartsRequestGate(
    gate(
      Effect.gen(function* () {
        const activeProxy = session.activeProxyUrl();
        return yield* fetchProviderBody({
          url,
          yard,
          proxy: activeProxy,
          receipt: true,
          context: label + " " + url,
          redirect: "manual",
          headers: () =>
            BrowserProfiles.documentHeaders(session.currentProfile(), {
              referer: `${origin}/`,
              fetchSite: "same-origin",
            }),
          // Every status is inspected here so the body is cancelled before stopping.
          // Transient residential proxy socket drops are retried once inside fetchCrawlDocument.
          retry: {
            timeoutMs: 25_000,
            retryLimit: 0,
            retryNetworkErrors: false,
            retryableStatusCodes: [],
          },
          read: async (response, signal) => {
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
              const diagnostics = responseDiagnostics(response);
              const hasRetryAfter =
                (response.headers.get("retry-after")?.trim().length ?? 0) > 0;
              await response.body?.cancel();
              throw new HeavyTruckPartsHttpStatusError(
                response.status,
                response.redirected,
                hasRetryAfter,
                diagnostics,
              );
            }
            // A body cut off under gzip, where Content-Length cannot be compared,
            // fails the document check as a retried request instead of reaching
            // the parser's same-day rejection.
            const raw = await readBoundedResponseText(
              response,
              label + " " + url,
              signal,
              2 * 1024 * 1024,
              decoding,
              BodyCheck.enforce("document"),
            );
            if (isClientChallengeHtml(raw)) {
              throw new HeavyTruckPartsChallengeError(raw);
            }
            return raw;
          },
        }).pipe(
          Effect.mapError((cause) => {
            const redacted = IngestionProxy.redactError(cause, activeProxy);
            return redacted instanceof Error
              ? redacted
              : new Error(String(redacted));
          }),
        );
      }).pipe(
        // Keep the deployed host lease through the body and completed gap.
        Effect.ensuring(Effect.sleep("4 seconds")),
        Effect.mapError((cause) =>
          cause instanceof Error ? cause : new Error(String(cause)),
        ),
        heavyTruckPartsHostSlot,
      ),
    ),
  );

  return Effect.gen(function* () {
    for (let retry = 0; ; retry += 1) {
      const outcome = yield* Effect.either(singleAttempt);
      if (Either.isRight(outcome)) return outcome.right;
      const error = outcome.left;
      if (
        !isRotatableProxyFailure(error) ||
        retry >= HTP_PROXY_MAX_RETRIES_PER_REQUEST ||
        !session.canRotate() ||
        !session.rotate()
      ) {
        return yield* Effect.fail(error);
      }
      const reason =
        error instanceof HeavyTruckPartsChallengeError
          ? "HTTP 200 Client Challenge"
          : "HTTP 403";
      yield* Effect.logWarning(
        `${label} ${url} received ${reason} via sticky proxy; rotated Evomi session (retry ${retry + 1}/${HTP_PROXY_MAX_RETRIES_PER_REQUEST}).`,
      );
    }
  });
}
