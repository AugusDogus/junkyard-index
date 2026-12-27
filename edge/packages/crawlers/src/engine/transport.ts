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
    readonly detail: string;
  };
  readonly NetworkError: { readonly url: string; readonly detail: string };
  readonly AdapterMissing: {
    readonly kind: TransportKind;
    readonly url: string;
    readonly detail: string;
  };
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

interface AttemptContext {
  readonly adapter: TransportAdapter;
  readonly site: SiteConfig;
  readonly limits: ResolvedEngineLimits;
  readonly session: ChunkTransportSession;
  readonly now: () => number;
  readonly sleep: (ms: number) => Effect.Effect<void>;
}

interface AttemptSuccess {
  readonly raw: TransportRawResponse;
  readonly signal: AbortSignal;
  readonly clearDeadline: () => void;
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
  const rawCf = getHeaderCaseInsensitive(headers, "cf-cache-status")?.trim() ?? "";
  const rawAge = getHeaderCaseInsensitive(headers, "age")?.trim() ?? "";
  const parsedAge = /^\d+$/.test(rawAge) ? Number(rawAge) : null;

  return {
    cfCacheStatus: rawCf.length > 0 ? rawCf : null,
    ageSeconds: parsedAge !== null && Number.isSafeInteger(parsedAge) ? parsedAge : null,
  };
}

function resolveAdapter(
  site: SiteConfig,
  transports: TransportRegistry,
  yardCode?: string,
  url?: string,
): Effect.Effect<TransportAdapter, TransportFailure> {
  const yardAdapter = yardCode !== undefined ? transports.yardAdapters?.get(yardCode) : undefined;

  if (yardAdapter !== undefined) return Effect.succeed(yardAdapter);

  const kind: TransportKind =
    (yardCode !== undefined ? site.yardTransports?.[yardCode] : undefined) ?? site.transport;

  const adapter = transports.adapters.get(kind);
  const targetUrl = url ?? site.baseUrl;

  return adapter !== undefined
    ? Effect.succeed(adapter)
    : Effect.fail(
        TransportFailure.AdapterMissing({
          kind,
          url: targetUrl,
          detail: `No TransportAdapter registered for "${kind}" (${targetUrl}).`,
        }),
      );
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

  for (const [key, value] of Object.entries(page.extraHeaders ?? {})) {
    if (key.toLowerCase() !== "user-agent") entries.set(key, value);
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

  return (
    mediaType === page.expectedMime ||
    (page.expectedMime === "application/xml" && mediaType === "text/xml") ||
    page.allowedContentTypes?.some((a) => mediaType === a.trim().toLowerCase()) === true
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
      detail: `Response for ${page.url} (${raw.bytes} bytes) exceeded ${limits.maxBodyBytes} byte cap.`,
    });
  }

  if (raw.status === 429) {
    return TransportFailure.RateLimited({
      status: 429,
      url: raw.finalUrl,
      retryAfterMs: parseRetryAfterMs(getHeaderCaseInsensitive(raw.headers, "retry-after"), nowMs),
      detail: `HTTP 429 rate limited for ${raw.finalUrl}.`,
    });
  }

  const allowed = page.allowedStatuses?.includes(raw.status) === true;
  const statusBase = { status: raw.status, url: raw.finalUrl };

  if ((raw.status === 401 || raw.status === 403 || raw.status === 451) && !allowed) {
    return TransportFailure.Refusal({
      ...statusBase,
      detail: `Upstream refused HTTP ${raw.status} for ${raw.finalUrl}.`,
    });
  }

  if (raw.status >= 500) {
    return TransportFailure.ServerError({
      ...statusBase,
      detail: `Upstream HTTP ${raw.status} for ${raw.finalUrl}.`,
    });
  }

  if ((raw.status < 200 || raw.status >= 300) && !allowed) {
    return TransportFailure.HttpError({
      ...statusBase,
      detail: `Unexpected HTTP ${raw.status} for ${raw.finalUrl}.`,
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
      detail: `Cross-host redirect from ${reqHost} to ${finalHost} rejected.`,
    });
  }

  const contentType = getHeaderCaseInsensitive(raw.headers, "content-type");

  return mimeMatchesExpected(page, contentType)
    ? null
    : TransportFailure.UnexpectedContentType({
        url: raw.finalUrl,
        expected: page.expectedMime,
        actual: contentType,
        detail: `Expected MIME ${page.expectedMime} for ${raw.finalUrl}, got ${String(contentType)}.`,
      });
}

function retryDelayForFailure(
  failure: TransportFailure,
  attempt: number,
  limits: ResolvedEngineLimits,
): number | null {
  if (attempt >= limits.maxRetries) return null;

  const backoff = limits.retryBaseBackoffMs * 2 ** attempt;

  if (TransportFailure.$is("Timeout")(failure) || TransportFailure.$is("NetworkError")(failure)) {
    return backoff;
  }

  if (TransportFailure.$is("ServerError")(failure)) {
    return failure.status === 502 || failure.status === 503 || failure.status === 504
      ? backoff
      : null;
  }

  if (TransportFailure.$is("RateLimited")(failure)) {
    const waitMs = failure.retryAfterMs ?? backoff;

    return waitMs <= limits.retryAfterInPlaceCapMs ? waitMs : null;
  }

  return null;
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

function budgetExceeded(ctx: AttemptContext, url: string): TransportFailure {
  return TransportFailure.ChunkWallBudgetExceeded({
    elapsedMs: ctx.now() - ctx.session.chunkStartedAt,
    budgetMs: ctx.limits.chunkWorkBudgetMs,
    url,
    detail: `Chunk wall budget exceeded for ${url}.`,
  });
}

function sendBudgetedAttempt(
  ctx: AttemptContext,
  req: {
    readonly url: string;
    readonly method: "GET" | "POST";
    readonly headers: HeaderRecord;
    readonly body?: string | undefined;
    readonly bodyMode: BodyMode;
    readonly yardCode?: string | undefined;
    readonly allowCrossHostRedirect?: boolean | undefined;
  },
): Effect.Effect<AttemptSuccess, TransportFailure> {
  return Effect.gen(function* () {
    const remaining = () => ctx.limits.chunkWorkBudgetMs - (ctx.now() - ctx.session.chunkStartedAt);

    if (remaining() <= 0) return yield* Effect.fail(budgetExceeded(ctx, req.url));

    yield* ctx.session.pacer.waitTurn(
      laneKeyFor(ctx.site, req.url),
      ctx.limits.spacingMs,
      ctx.now,
      ctx.sleep,
    );

    const remainingMs = remaining();

    if (remainingMs <= 0) return yield* Effect.fail(budgetExceeded(ctx, req.url));

    const budgetCapped = remainingMs < ctx.limits.requestTimeoutMs;
    const timeoutMs = Math.min(ctx.limits.requestTimeoutMs, remainingMs);
    const controller = new AbortController();
    const handle = setTimeout(() => controller.abort(), timeoutMs);
    const clearDeadline = () => clearTimeout(handle);

    const deadlineFail = (): TransportFailure =>
      budgetCapped || remaining() <= 0
        ? budgetExceeded(ctx, req.url)
        : TransportFailure.Timeout({
            timeoutMs,
            url: req.url,
            detail: `Request exceeded engine deadline of ${timeoutMs} ms for ${req.url}.`,
          });

    const guardedSend = ctx.adapter
      .send({
        ...req,
        timeoutMs,
        maxBodyBytes: ctx.limits.maxBodyBytes,
        signal: controller.signal,
      })
      .pipe(
        Effect.mapError((failure) =>
          TransportFailure.$is("Timeout")(failure) && (budgetCapped || remaining() <= 0)
            ? budgetExceeded(ctx, req.url)
            : failure,
        ),
      );

    const raced = yield* Effect.result(
      Effect.raceFirst(
        guardedSend,
        Effect.sleep(timeoutMs).pipe(
          Effect.andThen(Effect.suspend(() => Effect.fail(deadlineFail()))),
        ),
      ),
    );

    if (Result.isFailure(raced)) {
      clearDeadline();

      return yield* Effect.fail(raced.failure);
    }

    return { raw: raced.success, signal: controller.signal, clearDeadline };
  });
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

      const { raw, clearDeadline } = yield* sendBudgetedAttempt(
        { adapter, site, limits, session, now, sleep },
        {
          url: bootstrap.url,
          method: "GET",
          headers: {
            "user-agent": DEFAULT_ENGINE_USER_AGENT,
            accept: "text/html,application/xhtml+xml,*/*;q=0.8",
          },
          bodyMode: "text",
        },
      );

      clearDeadline();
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
      const ctx: AttemptContext = { adapter, site, limits, session, now, sleep };
      const bodyMode: BodyMode = page.bodyMode ?? "text";
      let attempt = 0;

      const handleFailure = (failure: TransportFailure) =>
        Effect.gen(function* () {
          const delayMs = retryDelayForFailure(failure, attempt, limits);

          if (delayMs === null) return yield* Effect.fail(failure);

          if (delayMs >= limits.chunkWorkBudgetMs - (now() - session.chunkStartedAt)) {
            return yield* Effect.fail(
              TransportFailure.$is("RateLimited")(failure)
                ? failure
                : budgetExceeded(ctx, page.url),
            );
          }

          yield* sleep(delayMs);
          attempt += 1;
        });

      for (;;) {
        const attemptResult = yield* Effect.result(
          sendBudgetedAttempt(ctx, {
            url: page.url,
            method: page.method ?? "GET",
            headers: buildEngineHeaders(page, session.cookieJar, params.bypassCache === true),
            body: page.body,
            bodyMode,
            yardCode: page.yardCode,
            allowCrossHostRedirect: page.allowCrossHostRedirect,
          }),
        );

        if (Result.isFailure(attemptResult)) {
          yield* handleFailure(attemptResult.failure);
          continue;
        }

        const { raw, signal, clearDeadline } = attemptResult.success;
        session.cookieJar.captureFromHeaders(raw.finalUrl, raw.headers, raw.setCookies);
        const failure = classifyHttpResponse(raw, page, limits, now());

        if (failure !== null) {
          clearDeadline();
          yield* handleFailure(failure);
          continue;
        }

        if (!(raw.body instanceof ReadableStream)) clearDeadline();

        const fetchedAt = now();

        const body: string | ReadableStream<Uint8Array> =
          raw.body instanceof ReadableStream
            ? wrapDeadlineCappedStream(
                raw.body,
                raw.finalUrl,
                limits.maxBodyBytes,
                signal,
                clearDeadline,
              )
            : raw.body;

        const sha256 = createHash("sha256")
          .update(
            body instanceof ReadableStream
              ? `stream:${raw.finalUrl}:${raw.bytes}:${fetchedAt}`
              : body,
            "utf8",
          )
          .digest("hex");

        return {
          finalUrl: raw.finalUrl,
          status: raw.status,
          fetchedAt,
          cache: extractCacheMetadata(raw.headers),
          contentType: getHeaderCaseInsensitive(raw.headers, "content-type"),
          bytes: raw.bytes,
          sha256,
          body,
        };
      }
    });
  },
} as const;
