import { createHash } from "node:crypto";
import { Data, Effect, Result } from "effect";
import type { ResolvedEngineLimits } from "./limits.ts";
import type { BodyMode, PageBody, PageRequest, SiteConfig, TransportKind } from "./public.ts";
import {
  ChunkWallBudgetStreamError,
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

export {
  ChunkWallBudgetStreamError,
  computeDeferredCooldownMs,
  createHttpTransportAdapter,
  type FetchLike,
};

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

const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36";

export function createChunkTransportSession(startedAt: number): ChunkTransportSession {
  return {
    cookieJar: createCookieJar(),
    pacer: createRequestPacer(),
    chunkStartedAt: startedAt,
    bootstrapped: false,
  };
}

function resolveAdapter(
  site: SiteConfig,
  transports: TransportRegistry,
  yardCode?: string,
  url?: string,
): Effect.Effect<TransportAdapter, TransportFailure> {
  const kind: TransportKind =
    (yardCode !== undefined ? site.yardTransports?.[yardCode] : undefined) ?? site.transport;

  const adapter = transports.adapters.get(kind);
  const target = url ?? site.baseUrl;

  return adapter !== undefined
    ? Effect.succeed(adapter)
    : Effect.fail(
        TransportFailure.AdapterMissing({
          kind,
          url: target,
          detail: `No TransportAdapter registered for "${kind}" (${target}).`,
        }),
      );
}

function buildHeaders(page: PageRequest, jar: CookieJar, bypassCache: boolean): HeaderRecord {
  const map = new Map<string, string>([
    ["user-agent", DEFAULT_UA],
    [
      "accept",
      page.expectedMime === "application/json"
        ? "application/json, text/plain, */*"
        : "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    ],
  ]);

  if (page.contentType !== undefined) map.set("content-type", page.contentType);

  for (const [k, v] of Object.entries(page.extraHeaders ?? {})) {
    if (k.toLowerCase() !== "user-agent") map.set(k, v);
  }

  const cookie = jar.headerFor(page.url);

  if (cookie !== null) map.set("cookie", cookie);

  if (bypassCache) {
    map.set("cache-control", "no-cache");
    map.set("pragma", "no-cache");
  }

  return Object.fromEntries(map);
}

function classifyResponse(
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
      detail: `Response (${raw.bytes} bytes) exceeded ${limits.maxBodyBytes} byte cap.`,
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

  if ((raw.status === 401 || raw.status === 403 || raw.status === 451) && !allowed) {
    return TransportFailure.Refusal({
      status: raw.status,
      url: raw.finalUrl,
      detail: `Upstream refused HTTP ${raw.status} for ${raw.finalUrl}.`,
    });
  }

  if (raw.status >= 500) {
    return TransportFailure.ServerError({
      status: raw.status,
      url: raw.finalUrl,
      detail: `Upstream HTTP ${raw.status} for ${raw.finalUrl}.`,
    });
  }

  if ((raw.status < 200 || raw.status >= 300) && !allowed) {
    return TransportFailure.HttpError({
      status: raw.status,
      url: raw.finalUrl,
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

  const ct = getHeaderCaseInsensitive(raw.headers, "content-type");

  if (ct === null || ct.trim().length === 0) return null;

  const media = (ct.split(";")[0] ?? "").trim().toLowerCase();

  const okMime =
    media === page.expectedMime ||
    (page.expectedMime === "application/xml" && media === "text/xml") ||
    page.allowedContentTypes?.some((a) => media === a.trim().toLowerCase()) === true;

  return okMime
    ? null
    : TransportFailure.UnexpectedContentType({
        url: raw.finalUrl,
        expected: page.expectedMime,
        actual: ct,
        detail: `Expected MIME ${page.expectedMime}, got ${ct}.`,
      });
}

function retryDelay(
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
    const wait = failure.retryAfterMs ?? backoff;

    return wait <= limits.retryAfterInPlaceCapMs ? wait : null;
  }

  return null;
}

function laneKey(site: SiteConfig, url: string): string {
  if (site.sharedOriginGroup !== undefined && site.sharedOriginGroup.trim().length > 0) {
    return `shared:${site.sharedOriginGroup.trim()}`;
  }

  try {
    return `origin:${new URL(url).origin}`;
  } catch {
    return `site:${site.baseUrl}`;
  }
}

function sendBudgeted(
  adapter: TransportAdapter,
  params: Omit<ExecutePageParams, "page" | "transports" | "bypassCache">,
  req: Omit<TransportFetchRequest, "timeoutMs" | "maxBodyBytes" | "signal">,
) {
  return Effect.gen(function* () {
    const { site, limits, session, now, sleep } = params;
    const rem = () => limits.chunkWorkBudgetMs - (now() - session.chunkStartedAt);

    const wallExceeded = () =>
      TransportFailure.ChunkWallBudgetExceeded({
        elapsedMs: now() - session.chunkStartedAt,
        budgetMs: limits.chunkWorkBudgetMs,
        url: req.url,
        detail: `Chunk wall budget exceeded for ${req.url}.`,
      });

    if (rem() <= 0) return yield* Effect.fail(wallExceeded());

    yield* session.pacer.waitTurn(laneKey(site, req.url), limits.spacingMs, now, sleep);

    const remainingMs = rem();

    if (remainingMs <= 0) return yield* Effect.fail(wallExceeded());

    const budgetCapped = remainingMs < limits.requestTimeoutMs;
    const timeoutMs = Math.min(limits.requestTimeoutMs, remainingMs);
    const controller = new AbortController();
    const handle = setTimeout(() => controller.abort(), timeoutMs);
    const clearDeadline = () => clearTimeout(handle);

    const deadlineFail = () =>
      budgetCapped || rem() <= 0
        ? wallExceeded()
        : TransportFailure.Timeout({
            timeoutMs,
            url: req.url,
            detail: `Request exceeded engine deadline of ${timeoutMs} ms for ${req.url}.`,
          });

    const guarded = adapter
      .send({ ...req, timeoutMs, maxBodyBytes: limits.maxBodyBytes, signal: controller.signal })
      .pipe(
        Effect.mapError((f) =>
          TransportFailure.$is("Timeout")(f) && (budgetCapped || rem() <= 0) ? wallExceeded() : f,
        ),
      );

    const raced = yield* Effect.result(
      Effect.raceFirst(
        guarded,
        Effect.sleep(timeoutMs).pipe(
          Effect.andThen(Effect.suspend(() => Effect.fail(deadlineFail()))),
        ),
      ),
    );

    if (Result.isFailure(raced)) {
      clearDeadline();

      return yield* Effect.fail(raced.failure);
    }

    return { raw: raced.success, signal: controller.signal, budgetCapped, clearDeadline };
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
      const boot = site.sessionBootstrap;

      if (boot === undefined || session.bootstrapped) return;

      const adapter = yield* resolveAdapter(site, transports, undefined, boot.url);

      const { raw, clearDeadline } = yield* sendBudgeted(
        adapter,
        { site, limits, session, now, sleep },
        {
          url: boot.url,
          method: "GET",
          headers: { "user-agent": DEFAULT_UA, accept: "text/html,*/*;q=0.8" },
          bodyMode: "text",
        },
      );

      clearDeadline();
      session.cookieJar.captureFromHeaders(raw.finalUrl, raw.headers, raw.setCookies);

      if (!boot.acceptStatuses.includes(raw.status)) {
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
      let attempt = 0;

      const onFailure = (f: TransportFailure) =>
        Effect.gen(function* () {
          const delay = retryDelay(f, attempt, limits);

          if (delay === null) return yield* Effect.fail(f);

          if (delay >= limits.chunkWorkBudgetMs - (now() - session.chunkStartedAt)) {
            return yield* Effect.fail(
              TransportFailure.$is("RateLimited")(f)
                ? f
                : TransportFailure.ChunkWallBudgetExceeded({
                    elapsedMs: now() - session.chunkStartedAt,
                    budgetMs: limits.chunkWorkBudgetMs,
                    url: page.url,
                    detail: `Chunk wall budget exceeded during retry backoff for ${page.url}.`,
                  }),
            );
          }

          yield* sleep(delay);
          attempt += 1;
        });

      for (;;) {
        const res = yield* Effect.result(
          sendBudgeted(
            adapter,
            { site, limits, session, now, sleep },
            {
              url: page.url,
              method: page.method ?? "GET",
              headers: buildHeaders(page, session.cookieJar, params.bypassCache === true),
              body: page.body,
              bodyMode: page.bodyMode ?? "text",
              yardCode: page.yardCode,
              allowCrossHostRedirect: page.allowCrossHostRedirect,
            },
          ),
        );

        if (Result.isFailure(res)) {
          yield* onFailure(res.failure);
          continue;
        }

        const { raw, signal, budgetCapped, clearDeadline } = res.success;
        session.cookieJar.captureFromHeaders(raw.finalUrl, raw.headers, raw.setCookies);
        const failure = classifyResponse(raw, page, limits, now());

        if (failure !== null) {
          clearDeadline();
          yield* onFailure(failure);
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
                budgetCapped,
                clearDeadline,
              )
            : raw.body;

        const rawCf = getHeaderCaseInsensitive(raw.headers, "cf-cache-status")?.trim() ?? "";
        const rawAge = getHeaderCaseInsensitive(raw.headers, "age")?.trim() ?? "";

        const age =
          /^\d+$/.test(rawAge) && Number.isSafeInteger(Number(rawAge)) ? Number(rawAge) : null;

        return {
          finalUrl: raw.finalUrl,
          status: raw.status,
          fetchedAt,
          cache: { cfCacheStatus: rawCf.length > 0 ? rawCf : null, ageSeconds: age },
          contentType: getHeaderCaseInsensitive(raw.headers, "content-type"),
          bytes: raw.bytes,
          sha256: createHash("sha256")
            .update(
              body instanceof ReadableStream
                ? `stream:${raw.finalUrl}:${raw.bytes}:${fetchedAt}`
                : body,
              "utf8",
            )
            .digest("hex"),
          body,
        };
      }
    });
  },
} as const;
