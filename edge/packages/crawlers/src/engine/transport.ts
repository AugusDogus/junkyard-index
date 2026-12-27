import { createHash } from "node:crypto";
import { Data, Effect, Result } from "effect";
import type { ResolvedEngineLimits } from "./limits.ts";
import type {
  BodyMode,
  PageBody,
  PageCacheMetadata,
  PageRequest,
  SiteConfig,
  TransportKind,
} from "./public.ts";
import {
  computeDeferredCooldownMs,
  createCookieJar,
  createHttpTransportAdapter,
  createRequestPacer,
  getHeaderCaseInsensitive,
  hostOf,
  parseRetryAfterMs,
  wrapDeadlineCappedStream,
  type CookieJar,
  type FetchLike,
  type RequestPacer,
} from "./transport-http.ts";

export { computeDeferredCooldownMs, createHttpTransportAdapter, type FetchLike };

export type TransportFailure = Data.TaggedEnum<{
  readonly Refusal: { readonly status: number; readonly url: string; readonly detail: string };
  readonly HttpError: { readonly status: number; readonly url: string; readonly detail: string };
  readonly UnexpectedRedirect: {
    readonly fromUrl: string;
    readonly finalUrl: string;
    readonly detail: string;
  };
  readonly UnexpectedContentType: {
    readonly url: string;
    readonly expected: string;
    readonly actual: string | null;
    readonly detail: string;
  };
  readonly RateLimited: {
    readonly status: 429;
    readonly url: string;
    readonly retryAfterMs: number | null;
    readonly detail: string;
  };
  readonly ServerError: { readonly status: number; readonly url: string; readonly detail: string };
  readonly Timeout: { readonly timeoutMs: number; readonly url: string; readonly detail: string };
  readonly TruncatedBody: {
    readonly maxBodyBytes: number;
    readonly receivedBytes: number;
    readonly url: string;
    readonly detail: string;
  };
  readonly ChunkWallBudgetExceeded: {
    readonly elapsedMs: number;
    readonly budgetMs: number;
    readonly url: string;
  };
  readonly NetworkError: { readonly url: string; readonly detail: string };
  readonly AdapterMissing: { readonly kind: TransportKind; readonly url: string };
}>;

export const TransportFailure = Data.taggedEnum<TransportFailure>();

export type HeaderRecord = Readonly<Record<string, string>>;

export interface TransportFetchRequest {
  readonly url: string;
  readonly method: "GET" | "POST";
  readonly headers: HeaderRecord;
  readonly body?: string | undefined;
  readonly timeoutMs: number;
  readonly maxBodyBytes: number;
  readonly bodyMode: BodyMode;
  readonly signal: AbortSignal;
  readonly yardCode?: string | undefined;
  readonly allowCrossHostRedirect?: boolean | undefined;
}

export interface TransportRawResponse {
  readonly status: number;
  readonly finalUrl: string;
  readonly headers: HeaderRecord;
  readonly setCookies?: readonly string[] | undefined;
  readonly body: string | ReadableStream<Uint8Array>;
  readonly bytes: number;
  readonly truncated?: boolean | undefined;
}

export interface TransportAdapter {
  readonly kind: TransportKind;
  readonly name: string;
  readonly send: (
    request: TransportFetchRequest,
  ) => Effect.Effect<TransportRawResponse, TransportFailure>;
}

export interface TransportRegistry {
  readonly adapters: ReadonlyMap<TransportKind, TransportAdapter>;
  readonly yardAdapters?: ReadonlyMap<string, TransportAdapter> | undefined;
}

export interface ChunkTransportSession {
  readonly cookieJar: CookieJar;
  readonly pacer: RequestPacer;
  readonly chunkStartedAt: number;
  bootstrapped: boolean;
}

export interface ExecutePageParams {
  readonly site: SiteConfig;
  readonly page: PageRequest;
  readonly limits: ResolvedEngineLimits;
  readonly transports: TransportRegistry;
  readonly session: ChunkTransportSession;
  readonly now: () => number;
  readonly sleep: (ms: number) => Effect.Effect<void>;
  readonly bypassCache?: boolean | undefined;
}

const DEFAULT_ENGINE_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36";

export function createChunkTransportSession(startedAt: number): ChunkTransportSession {
  return {
    cookieJar: createCookieJar(),
    pacer: createRequestPacer(),
    chunkStartedAt: startedAt,
    bootstrapped: false,
  };
}

function extractCacheMetadata(headers: HeaderRecord): PageCacheMetadata {
  const rawCf = getHeaderCaseInsensitive(headers, "cf-cache-status");
  const cfCacheStatus = rawCf !== null && rawCf.trim().length > 0 ? rawCf.trim() : null;
  const rawAge = getHeaderCaseInsensitive(headers, "age");
  const parsedAge = rawAge !== null && /^\d+$/.test(rawAge.trim()) ? Number(rawAge.trim()) : null;

  return {
    cfCacheStatus,
    ageSeconds: parsedAge !== null && Number.isSafeInteger(parsedAge) ? parsedAge : null,
  };
}

function resolveAdapter(
  site: SiteConfig,
  transports: TransportRegistry,
  yardCode?: string,
  url?: string,
): Effect.Effect<TransportAdapter, TransportFailure> {
  if (yardCode !== undefined) {
    const yardAdapter = transports.yardAdapters?.get(yardCode);

    if (yardAdapter !== undefined) return Effect.succeed(yardAdapter);
  }

  const kind: TransportKind =
    (yardCode !== undefined ? site.yardTransports?.[yardCode] : undefined) ?? site.transport;

  const adapter = transports.adapters.get(kind);

  return adapter !== undefined
    ? Effect.succeed(adapter)
    : Effect.fail(TransportFailure.AdapterMissing({ kind, url: url ?? site.baseUrl }));
}

function buildEngineHeaders(
  page: PageRequest,
  cookieJar: CookieJar,
  bypassCache: boolean,
): HeaderRecord {
  const entries = new Map<string, string>([
    ["user-agent", DEFAULT_ENGINE_USER_AGENT],
    [
      "accept",
      page.expectedMime === "application/json"
        ? "application/json, text/plain, */*"
        : "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    ],
  ]);

  if (page.contentType !== undefined) entries.set("content-type", page.contentType);

  if (page.extraHeaders !== undefined) {
    for (const [key, value] of Object.entries(page.extraHeaders)) {
      if (key.toLowerCase() !== "user-agent") entries.set(key, value);
    }
  }

  const cookie = cookieJar.headerFor(page.url);

  if (cookie !== null) entries.set("cookie", cookie);

  if (bypassCache) {
    entries.set("cache-control", "no-cache");
    entries.set("pragma", "no-cache");
  }

  return Object.fromEntries(entries);
}

function mimeMatchesExpected(page: PageRequest, contentType: string | null): boolean {
  if (contentType === null || contentType.trim().length === 0) return true;

  const mediaType = (contentType.split(";")[0] ?? "").trim().toLowerCase();

  if (mediaType === page.expectedMime) return true;

  if (page.expectedMime === "application/xml" && mediaType === "text/xml") return true;

  return (
    page.allowedContentTypes?.some((allowed) => mediaType === allowed.trim().toLowerCase()) === true
  );
}

function classifyHttpResponse(
  raw: TransportRawResponse,
  page: PageRequest,
  limits: ResolvedEngineLimits,
  nowMs: number,
): TransportFailure | null {
  if (raw.truncated === true || raw.bytes > limits.maxBodyBytes) {
    return TransportFailure.TruncatedBody({
      maxBodyBytes: limits.maxBodyBytes,
      receivedBytes: raw.bytes,
      url: raw.finalUrl,
      detail: `Response for ${page.url} (${raw.bytes} bytes) was truncated or exceeded ${limits.maxBodyBytes} byte cap.`,
    });
  }

  if (raw.status === 429) {
    return TransportFailure.RateLimited({
      status: 429,
      url: raw.finalUrl,
      retryAfterMs: parseRetryAfterMs(getHeaderCaseInsensitive(raw.headers, "retry-after"), nowMs),
      detail: `Upstream rate limited request with HTTP 429 for ${raw.finalUrl}.`,
    });
  }

  if (raw.status === 401 || raw.status === 403 || raw.status === 451) {
    if (page.allowedStatuses?.includes(raw.status) !== true) {
      return TransportFailure.Refusal({
        status: raw.status,
        url: raw.finalUrl,
        detail: `Upstream refused request with HTTP ${raw.status} for ${raw.finalUrl}.`,
      });
    }
  } else if (raw.status >= 500) {
    return TransportFailure.ServerError({
      status: raw.status,
      url: raw.finalUrl,
      detail: `Upstream returned HTTP ${raw.status} for ${raw.finalUrl}.`,
    });
  } else if (
    (raw.status < 200 || raw.status >= 300) &&
    page.allowedStatuses?.includes(raw.status) !== true
  ) {
    return TransportFailure.HttpError({
      status: raw.status,
      url: raw.finalUrl,
      detail: `Upstream returned unexpected HTTP ${raw.status} for ${raw.finalUrl}.`,
    });
  }

  const reqHost = hostOf(page.url);
  const finalHost = hostOf(raw.finalUrl);

  if (
    reqHost !== null &&
    finalHost !== null &&
    reqHost !== finalHost &&
    page.allowCrossHostRedirect !== true
  ) {
    return TransportFailure.UnexpectedRedirect({
      fromUrl: page.url,
      finalUrl: raw.finalUrl,
      detail: `Cross-host redirect from ${reqHost} to ${finalHost} rejected unless explicitly allowed.`,
    });
  }

  const contentType = getHeaderCaseInsensitive(raw.headers, "content-type");

  if (!mimeMatchesExpected(page, contentType)) {
    return TransportFailure.UnexpectedContentType({
      url: raw.finalUrl,
      expected: page.expectedMime,
      actual: contentType,
      detail: `Expected MIME ${page.expectedMime} for ${raw.finalUrl}, got ${String(contentType)}.`,
    });
  }

  return null;
}

function retryDelayForFailure(
  failure: TransportFailure,
  attempt: number,
  limits: ResolvedEngineLimits,
): number | null {
  if (attempt >= limits.maxRetries) return null;

  return TransportFailure.$match(failure, {
    Timeout: () => limits.retryBaseBackoffMs * 2 ** attempt,
    NetworkError: () => limits.retryBaseBackoffMs * 2 ** attempt,
    ServerError: ({ status }) =>
      status === 502 || status === 503 || status === 504
        ? limits.retryBaseBackoffMs * 2 ** attempt
        : null,
    RateLimited: ({ retryAfterMs }) => {
      const waitMs = retryAfterMs ?? limits.retryBaseBackoffMs * 2 ** attempt;

      return waitMs <= limits.retryAfterInPlaceCapMs ? waitMs : null;
    },
    Refusal: () => null,
    HttpError: () => null,
    UnexpectedRedirect: () => null,
    UnexpectedContentType: () => null,
    TruncatedBody: () => null,
    ChunkWallBudgetExceeded: () => null,
    AdapterMissing: () => null,
  });
}

function laneKeyFor(site: SiteConfig, url: string): string {
  if (site.sharedOriginGroup !== undefined && site.sharedOriginGroup.trim().length > 0) {
    return `shared:${site.sharedOriginGroup.trim()}`;
  }

  try {
    return `origin:${new URL(url).origin}`;
  } catch {
    return `site:${site.baseUrl}`;
  }
}

export const EngineTransport = {
  runSessionBootstrap(
    site: SiteConfig,
    limits: ResolvedEngineLimits,
    transports: TransportRegistry,
    session: ChunkTransportSession,
    now: () => number,
    sleep: (ms: number) => Effect.Effect<void>,
  ): Effect.Effect<void, TransportFailure> {
    return Effect.gen(function* () {
      const bootstrap = site.sessionBootstrap;

      if (bootstrap === undefined || session.bootstrapped) return;

      const adapter = yield* resolveAdapter(site, transports, undefined, bootstrap.url);
      const remainingBudgetMs = limits.chunkWorkBudgetMs - (now() - session.chunkStartedAt);

      if (remainingBudgetMs <= 0) {
        return yield* Effect.fail(
          TransportFailure.ChunkWallBudgetExceeded({
            elapsedMs: now() - session.chunkStartedAt,
            budgetMs: limits.chunkWorkBudgetMs,
            url: bootstrap.url,
          }),
        );
      }

      yield* session.pacer.waitTurn(laneKeyFor(site, bootstrap.url), limits.spacingMs, now, sleep);
      const effectiveTimeoutMs = Math.min(limits.requestTimeoutMs, remainingBudgetMs);
      const controller = new AbortController();
      const timeoutHandle = setTimeout(() => controller.abort(), effectiveTimeoutMs);

      const raw = yield* adapter
        .send({
          url: bootstrap.url,
          method: "GET",
          headers: {
            "user-agent": DEFAULT_ENGINE_USER_AGENT,
            accept: "text/html,application/xhtml+xml,*/*;q=0.8",
          },
          timeoutMs: effectiveTimeoutMs,
          maxBodyBytes: limits.maxBodyBytes,
          bodyMode: "text",
          signal: controller.signal,
        })
        .pipe(Effect.ensuring(Effect.sync(() => clearTimeout(timeoutHandle))));

      session.cookieJar.captureFromHeaders(raw.finalUrl, raw.headers, raw.setCookies);

      if (!bootstrap.acceptStatuses.includes(raw.status)) {
        return yield* Effect.fail(
          TransportFailure.Refusal({
            status: raw.status,
            url: raw.finalUrl,
            detail: `Session bootstrap returned unexpected HTTP ${raw.status}.`,
          }),
        );
      }

      session.bootstrapped = true;
    });
  },

  executePage(params: ExecutePageParams): Effect.Effect<PageBody, TransportFailure> {
    return Effect.gen(function* () {
      const { site, page, limits, transports, session, now, sleep } = params;
      yield* EngineTransport.runSessionBootstrap(site, limits, transports, session, now, sleep);

      const adapter = yield* resolveAdapter(site, transports, page.yardCode, page.url);
      const bodyMode: BodyMode = page.bodyMode ?? "text";
      const laneKey = laneKeyFor(site, page.url);
      let attempt = 0;

      for (;;) {
        const remainingBudgetMs = limits.chunkWorkBudgetMs - (now() - session.chunkStartedAt);

        if (remainingBudgetMs <= 0) {
          return yield* Effect.fail(
            TransportFailure.ChunkWallBudgetExceeded({
              elapsedMs: now() - session.chunkStartedAt,
              budgetMs: limits.chunkWorkBudgetMs,
              url: page.url,
            }),
          );
        }

        yield* session.pacer.waitTurn(laneKey, limits.spacingMs, now, sleep);
        const postPaceRemainingMs = limits.chunkWorkBudgetMs - (now() - session.chunkStartedAt);

        if (postPaceRemainingMs <= 0) {
          return yield* Effect.fail(
            TransportFailure.ChunkWallBudgetExceeded({
              elapsedMs: now() - session.chunkStartedAt,
              budgetMs: limits.chunkWorkBudgetMs,
              url: page.url,
            }),
          );
        }

        const effectiveTimeoutMs = Math.min(limits.requestTimeoutMs, postPaceRemainingMs);
        const controller = new AbortController();
        const timeoutHandle = setTimeout(() => controller.abort(), effectiveTimeoutMs);
        const headers = buildEngineHeaders(page, session.cookieJar, params.bypassCache === true);

        const sendResult = yield* Effect.result(
          adapter.send({
            url: page.url,
            method: page.method ?? "GET",
            headers,
            body: page.body,
            timeoutMs: effectiveTimeoutMs,
            maxBodyBytes: limits.maxBodyBytes,
            bodyMode,
            signal: controller.signal,
            yardCode: page.yardCode,
            allowCrossHostRedirect: page.allowCrossHostRedirect,
          }),
        );

        let failure: TransportFailure | null = null;
        let rawResponse: TransportRawResponse | null = null;

        if (Result.isFailure(sendResult)) {
          clearTimeout(timeoutHandle);
          failure = sendResult.failure;
        } else {
          rawResponse = sendResult.success;
          session.cookieJar.captureFromHeaders(
            rawResponse.finalUrl,
            rawResponse.headers,
            rawResponse.setCookies,
          );
          failure = classifyHttpResponse(rawResponse, page, limits, now());

          if (failure !== null || !(rawResponse.body instanceof ReadableStream)) {
            clearTimeout(timeoutHandle);
          }
        }

        if (failure !== null) {
          const delayMs = retryDelayForFailure(failure, attempt, limits);

          if (delayMs === null) return yield* Effect.fail(failure);

          if (delayMs >= limits.chunkWorkBudgetMs - (now() - session.chunkStartedAt)) {
            if (TransportFailure.$is("RateLimited")(failure)) return yield* Effect.fail(failure);

            return yield* Effect.fail(
              TransportFailure.ChunkWallBudgetExceeded({
                elapsedMs: now() - session.chunkStartedAt,
                budgetMs: limits.chunkWorkBudgetMs,
                url: page.url,
              }),
            );
          }

          yield* sleep(delayMs);
          attempt += 1;
          continue;
        }

        if (rawResponse === null) {
          clearTimeout(timeoutHandle);

          return yield* Effect.fail(
            TransportFailure.NetworkError({
              url: page.url,
              detail: `No response for ${page.url}.`,
            }),
          );
        }

        const fetchedAt = now();

        const body: string | ReadableStream<Uint8Array> =
          rawResponse.body instanceof ReadableStream
            ? wrapDeadlineCappedStream(
                rawResponse.body,
                rawResponse.finalUrl,
                limits.maxBodyBytes,
                controller.signal,
                () => clearTimeout(timeoutHandle),
              )
            : rawResponse.body;

        const sha256 = createHash("sha256")
          .update(
            body instanceof ReadableStream
              ? `stream:${rawResponse.finalUrl}:${rawResponse.bytes}:${fetchedAt}`
              : body,
            "utf8",
          )
          .digest("hex");

        return {
          finalUrl: rawResponse.finalUrl,
          status: rawResponse.status,
          fetchedAt,
          cache: extractCacheMetadata(rawResponse.headers),
          contentType: getHeaderCaseInsensitive(rawResponse.headers, "content-type"),
          bytes: rawResponse.bytes,
          sha256,
          body,
        };
      }
    });
  },
} as const;
