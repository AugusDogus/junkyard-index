import { createHash } from "node:crypto";
import { Data, Effect, Result } from "effect";
import { ENGINE_LIMITS, type ResolvedEngineLimits } from "./limits.ts";
import type {
  BodyMode,
  PageBody,
  PageCacheMetadata,
  PageRequest,
  SiteConfig,
  TransportKind,
} from "./public.ts";

// ============================================================================
// 1. Pluggable TransportAdapter Interface & Classified Failures
// ============================================================================

export type TransportFailure = Data.TaggedEnum<{
  readonly Refusal: {
    readonly status: number;
    readonly url: string;
    readonly detail: string;
  };
  readonly RateLimited: {
    readonly status: 429;
    readonly url: string;
    readonly retryAfterMs: number | null;
    readonly detail: string;
  };
  readonly ServerError: {
    readonly status: number;
    readonly url: string;
    readonly detail: string;
  };
  readonly Timeout: {
    readonly timeoutMs: number;
    readonly url: string;
    readonly detail: string;
  };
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
  readonly NetworkError: {
    readonly url: string;
    readonly detail: string;
  };
  readonly AdapterMissing: {
    readonly kind: TransportKind;
    readonly url: string;
  };
}>;

export const TransportFailure = Data.taggedEnum<TransportFailure>();

export interface TransportFetchRequest {
  readonly url: string;
  readonly method: "GET" | "POST";
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string | undefined;
  readonly timeoutMs: number;
  readonly maxBodyBytes: number;
  readonly bodyMode: BodyMode;
  readonly signal: AbortSignal;
  readonly yardCode?: string | undefined;
}

export interface TransportRawResponse {
  readonly status: number;
  readonly finalUrl: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string | ReadableStream<Uint8Array>;
  readonly bytes: number;
  readonly truncated?: boolean | undefined;
}

/**
 * Small pluggable transport interface. Adding a new reader for one yard
 * (HTTP, Evomi sticky proxy, Kernel browser, curl session) implements this
 * adapter once and never touches source files.
 */
export interface TransportAdapter {
  readonly kind: TransportKind;
  readonly name: string;
  readonly send: (
    request: TransportFetchRequest,
  ) => Effect.Effect<TransportRawResponse, TransportFailure>;
}

export interface TransportRegistry {
  readonly adapters: ReadonlyMap<TransportKind, TransportAdapter>;
  /** Optional per-yard adapter override (e.g. a dedicated browser/curl session for one yard). */
  readonly yardAdapters?: ReadonlyMap<string, TransportAdapter> | undefined;
}

// ============================================================================
// 2. Engine-Owned Headers, Cache Metadata, Retry-After, Cookie Jar, Pacing
// ============================================================================

const DEFAULT_ENGINE_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36";

function getHeaderCaseInsensitive(
  headers: Readonly<Record<string, string>>,
  target: string,
): string | null {
  const lower = target.toLowerCase();

  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value;
  }

  return null;
}

export function extractCacheMetadata(headers: Readonly<Record<string, string>>): PageCacheMetadata {
  const rawCfCache = getHeaderCaseInsensitive(headers, "cf-cache-status");

  const cfCacheStatus =
    rawCfCache !== null && rawCfCache.trim().length > 0 ? rawCfCache.trim() : null;

  const rawAge = getHeaderCaseInsensitive(headers, "age");

  let ageSeconds: number | null = null;

  if (rawAge !== null && /^\d+$/.test(rawAge.trim())) {
    const parsed = Number(rawAge.trim());

    if (Number.isSafeInteger(parsed) && parsed >= 0) {
      ageSeconds = parsed;
    }
  }

  return { cfCacheStatus, ageSeconds };
}

export function parseRetryAfterMs(headerValue: string | null, nowMs: number): number | null {
  if (headerValue === null) return null;

  const trimmed = headerValue.trim();

  if (trimmed.length === 0) return null;

  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);

    if (!Number.isFinite(seconds) || seconds < 0) return null;

    return Math.min(seconds * 1_000, ENGINE_LIMITS.retryAfterHeaderCeilingMs);
  }

  const parsedDateMs = Date.parse(trimmed);

  if (Number.isNaN(parsedDateMs)) return null;

  const delta = Math.max(0, parsedDateMs - nowMs);

  return Math.min(delta, ENGINE_LIMITS.retryAfterHeaderCeilingMs);
}

export function computeDeferredCooldownMs(
  retryAfterMs: number | null,
  limits: ResolvedEngineLimits,
): number {
  const fallbackMs = Math.min(60_000, limits.retryAfterDeferCapMs);

  if (retryAfterMs === null) return fallbackMs;

  return Math.max(1_000, Math.min(retryAfterMs, limits.retryAfterDeferCapMs));
}

export interface CookieJar {
  readonly captureFromHeaders: (url: string, headers: Readonly<Record<string, string>>) => void;
  readonly headerFor: (url: string) => string | null;
}

export function createCookieJar(): CookieJar {
  const cookiesByOrigin = new Map<string, Map<string, string>>();

  const originKey = (url: string): string => {
    try {
      return new URL(url).origin;
    } catch {
      return url;
    }
  };

  return {
    captureFromHeaders(url, headers) {
      const origin = originKey(url);
      let jar = cookiesByOrigin.get(origin);

      for (const [key, value] of Object.entries(headers)) {
        if (key.toLowerCase() !== "set-cookie") continue;

        const segments = value.split(/,(?=\s*[^;=,\s]+=)/);

        for (const segment of segments) {
          const pair = segment.split(";")[0]?.trim() ?? "";
          const eqIdx = pair.indexOf("=");

          if (eqIdx <= 0) continue;

          const name = pair.slice(0, eqIdx).trim();
          const val = pair.slice(eqIdx + 1).trim();

          if (name.length === 0) continue;

          if (jar === undefined) {
            jar = new Map<string, string>();
            cookiesByOrigin.set(origin, jar);
          }

          jar.set(name, val);
        }
      }
    },

    headerFor(url) {
      const jar = cookiesByOrigin.get(originKey(url));

      if (jar === undefined || jar.size === 0) return null;

      return [...jar.entries()].map(([name, val]) => `${name}=${val}`).join("; ");
    },
  };
}

export interface RequestPacer {
  readonly waitTurn: (
    laneKey: string,
    spacingMs: number,
    now: () => number,
    sleep: (ms: number) => Effect.Effect<void>,
  ) => Effect.Effect<void>;
}

export function createRequestPacer(): RequestPacer {
  const lastRequestByLane = new Map<string, number>();

  return {
    waitTurn(laneKey, spacingMs, now, sleep) {
      return Effect.gen(function* () {
        if (spacingMs <= 0) {
          lastRequestByLane.set(laneKey, now());

          return;
        }

        const current = now();
        const last = lastRequestByLane.get(laneKey);

        if (last !== undefined) {
          const elapsed = current - last;

          if (elapsed < spacingMs) {
            yield* sleep(spacingMs - elapsed);
          }
        }

        lastRequestByLane.set(laneKey, now());
      });
    },
  };
}

// ============================================================================
// 3. Default Fetch-Backed HTTP TransportAdapter (Supports Streaming Cap)
// ============================================================================

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export type HeaderRecord = Readonly<Record<string, string>>;

function headersToRecord(headers: Headers): HeaderRecord {
  const pairs: [string, string][] = [];

  headers.forEach((value, key) => {
    pairs.push([key.toLowerCase(), value]);
  });

  return Object.fromEntries(pairs);
}

function readTextWithCap(
  response: Response,
  url: string,
  maxBodyBytes: number,
): Effect.Effect<{ readonly text: string; readonly bytes: number }, TransportFailure> {
  return Effect.tryPromise({
    try: async () => {
      if (response.body === null) {
        return { text: "", bytes: 0 };
      }

      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let totalBytes = 0;

      for (;;) {
        const step = await reader.read();

        if (step.done) break;
        totalBytes += step.value.byteLength;

        if (totalBytes > maxBodyBytes) {
          await reader.cancel();
          throw TransportFailure.TruncatedBody({
            maxBodyBytes,
            receivedBytes: totalBytes,
            url,
            detail: `Response body exceeded ${maxBodyBytes} byte limit (${totalBytes} bytes received).`,
          });
        }

        chunks.push(step.value);
      }

      const combined = new Uint8Array(totalBytes);
      let offset = 0;

      for (const chunk of chunks) {
        combined.set(chunk, offset);
        offset += chunk.byteLength;
      }

      return { text: new TextDecoder().decode(combined), bytes: totalBytes };
    },
    catch: (cause) => {
      if (TransportFailure.$is("TruncatedBody")(cause)) return cause;

      return TransportFailure.NetworkError({
        url,
        detail: cause instanceof Error ? cause.message : String(cause),
      });
    },
  });
}

function wrapCappedStream(
  source: ReadableStream<Uint8Array>,
  url: string,
  maxBodyBytes: number,
): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  let seenBytes = 0;

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const step = await reader.read();

      if (step.done) {
        controller.close();

        return;
      }

      seenBytes += step.value.byteLength;

      if (seenBytes > maxBodyBytes) {
        await reader.cancel();
        controller.error(
          new Error(`Response stream exceeded ${maxBodyBytes} byte cap for ${url}.`),
        );

        return;
      }

      controller.enqueue(step.value);
    },
    async cancel() {
      await reader.cancel();
    },
  });
}

export function createHttpTransportAdapter(
  fetchImpl: FetchLike = globalThis.fetch,
): TransportAdapter {
  return {
    kind: "http",
    name: "default-http",
    send(request) {
      return Effect.gen(function* () {
        const fetchInit: RequestInit =
          request.body !== undefined
            ? {
                method: request.method,
                headers: request.headers,
                body: request.body,
                signal: request.signal,
              }
            : {
                method: request.method,
                headers: request.headers,
                signal: request.signal,
              };

        const response = yield* Effect.tryPromise({
          try: () => fetchImpl(request.url, fetchInit),
          catch: (cause) => {
            if (request.signal.aborted) {
              return TransportFailure.Timeout({
                timeoutMs: request.timeoutMs,
                url: request.url,
                detail: `Request timed out after ${request.timeoutMs} ms.`,
              });
            }

            return TransportFailure.NetworkError({
              url: request.url,
              detail: cause instanceof Error ? cause.message : String(cause),
            });
          },
        });

        const headers = headersToRecord(response.headers);
        const finalUrl = response.url.length > 0 ? response.url : request.url;

        if (request.bodyMode === "stream") {
          const contentLengthHeader = getHeaderCaseInsensitive(headers, "content-length");

          const declaredBytes =
            contentLengthHeader !== null && /^\d+$/.test(contentLengthHeader.trim())
              ? Number(contentLengthHeader.trim())
              : 0;

          if (declaredBytes > request.maxBodyBytes) {
            return yield* Effect.fail(
              TransportFailure.TruncatedBody({
                maxBodyBytes: request.maxBodyBytes,
                receivedBytes: declaredBytes,
                url: finalUrl,
                detail: `Declared Content-Length ${declaredBytes} exceeds ${request.maxBodyBytes} byte cap.`,
              }),
            );
          }

          const stream =
            response.body === null
              ? new ReadableStream<Uint8Array>({
                  start(controller) {
                    controller.close();
                  },
                })
              : wrapCappedStream(response.body, finalUrl, request.maxBodyBytes);

          return {
            status: response.status,
            finalUrl,
            headers,
            body: stream,
            bytes: declaredBytes,
          };
        }

        const read = yield* readTextWithCap(response, finalUrl, request.maxBodyBytes);

        return {
          status: response.status,
          finalUrl,
          headers,
          body: read.text,
          bytes: read.bytes,
        };
      });
    },
  };
}

// ============================================================================
// 4. Unified Engine Transport Executor
// ============================================================================

export interface ChunkTransportSession {
  readonly cookieJar: CookieJar;
  readonly pacer: RequestPacer;
  readonly chunkStartedAt: number;
  bootstrapped: boolean;
}

export function createChunkTransportSession(startedAt: number): ChunkTransportSession {
  return {
    cookieJar: createCookieJar(),
    pacer: createRequestPacer(),
    chunkStartedAt: startedAt,
    bootstrapped: false,
  };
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

  if (adapter === undefined) {
    return Effect.fail(
      TransportFailure.AdapterMissing({
        kind,
        url: url ?? site.baseUrl,
      }),
    );
  }

  return Effect.succeed(adapter);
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

  if (page.contentType !== undefined) {
    entries.set("content-type", page.contentType);
  }

  if (page.extraHeaders !== undefined) {
    for (const [key, value] of Object.entries(page.extraHeaders)) {
      if (key.toLowerCase() === "user-agent") continue;
      entries.set(key, value);
    }
  }

  const cookie = cookieJar.headerFor(page.url);

  if (cookie !== null) {
    entries.set("cookie", cookie);
  }

  if (bypassCache) {
    entries.set("cache-control", "no-cache");
    entries.set("pragma", "no-cache");
  }

  return Object.fromEntries(entries);
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function classifyHttpResponse(
  raw: TransportRawResponse,
  url: string,
  limits: ResolvedEngineLimits,
  nowMs: number,
): TransportFailure | null {
  if (raw.truncated === true) {
    return TransportFailure.TruncatedBody({
      maxBodyBytes: limits.maxBodyBytes,
      receivedBytes: raw.bytes,
      url: raw.finalUrl,
      detail: `Response for ${url} was truncated at ${raw.bytes} bytes.`,
    });
  }

  if (raw.bytes > limits.maxBodyBytes) {
    return TransportFailure.TruncatedBody({
      maxBodyBytes: limits.maxBodyBytes,
      receivedBytes: raw.bytes,
      url: raw.finalUrl,
      detail: `Response for ${url} (${raw.bytes} bytes) exceeded ${limits.maxBodyBytes} byte cap.`,
    });
  }

  if (raw.status === 401 || raw.status === 403 || raw.status === 451) {
    return TransportFailure.Refusal({
      status: raw.status,
      url: raw.finalUrl,
      detail: `Upstream refused request with HTTP ${raw.status} for ${raw.finalUrl}.`,
    });
  }

  if (raw.status === 429) {
    const retryAfterHeader = getHeaderCaseInsensitive(raw.headers, "retry-after");
    const retryAfterMs = parseRetryAfterMs(retryAfterHeader, nowMs);

    return TransportFailure.RateLimited({
      status: 429,
      url: raw.finalUrl,
      retryAfterMs,
      detail: `Upstream rate limited request with HTTP 429 for ${raw.finalUrl}.`,
    });
  }

  if (raw.status >= 500) {
    return TransportFailure.ServerError({
      status: raw.status,
      url: raw.finalUrl,
      detail: `Upstream returned HTTP ${raw.status} for ${raw.finalUrl}.`,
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
      const elapsedMs = now() - session.chunkStartedAt;

      if (elapsedMs >= limits.chunkWorkBudgetMs) {
        return yield* Effect.fail(
          TransportFailure.ChunkWallBudgetExceeded({
            elapsedMs,
            budgetMs: limits.chunkWorkBudgetMs,
            url: bootstrap.url,
          }),
        );
      }

      yield* session.pacer.waitTurn(laneKeyFor(site, bootstrap.url), limits.spacingMs, now, sleep);

      const controller = new AbortController();
      const timeoutHandle = setTimeout(() => controller.abort(), limits.requestTimeoutMs);

      const raw = yield* adapter
        .send({
          url: bootstrap.url,
          method: "GET",
          headers: {
            "user-agent": DEFAULT_ENGINE_USER_AGENT,
            accept: "text/html,application/xhtml+xml,*/*;q=0.8",
          },
          timeoutMs: limits.requestTimeoutMs,
          maxBodyBytes: limits.maxBodyBytes,
          bodyMode: "text",
          signal: controller.signal,
        })
        .pipe(
          Effect.ensuring(
            Effect.sync(() => {
              clearTimeout(timeoutHandle);
            }),
          ),
        );

      session.cookieJar.captureFromHeaders(raw.finalUrl, raw.headers);

      if (!bootstrap.acceptStatuses.includes(raw.status)) {
        const classified = classifyHttpResponse(raw, bootstrap.url, limits, now());

        return yield* Effect.fail(
          classified ??
            TransportFailure.Refusal({
              status: raw.status,
              url: raw.finalUrl,
              detail: `Session bootstrap returned unexpected HTTP ${raw.status} (expected one of ${bootstrap.acceptStatuses.join(", ")}).`,
            }),
        );
      }

      session.bootstrapped = true;
    });
  },

  executePage(params: ExecutePageParams): Effect.Effect<PageBody, TransportFailure> {
    return Effect.gen(function* () {
      const { site, page, limits, transports, session, now, sleep } = params;
      const bypassCache = params.bypassCache === true;

      yield* EngineTransport.runSessionBootstrap(site, limits, transports, session, now, sleep);

      const adapter = yield* resolveAdapter(site, transports, page.yardCode, page.url);
      const bodyMode: BodyMode = page.bodyMode ?? "text";
      const laneKey = laneKeyFor(site, page.url);

      let attempt = 0;

      for (;;) {
        const elapsedMs = now() - session.chunkStartedAt;

        if (elapsedMs >= limits.chunkWorkBudgetMs) {
          return yield* Effect.fail(
            TransportFailure.ChunkWallBudgetExceeded({
              elapsedMs,
              budgetMs: limits.chunkWorkBudgetMs,
              url: page.url,
            }),
          );
        }

        yield* session.pacer.waitTurn(laneKey, limits.spacingMs, now, sleep);

        const controller = new AbortController();
        const timeoutHandle = setTimeout(() => controller.abort(), limits.requestTimeoutMs);

        const headers = buildEngineHeaders(page, session.cookieJar, bypassCache);

        const result = yield* Effect.result(
          adapter
            .send({
              url: page.url,
              method: page.method ?? "GET",
              headers,
              body: page.body,
              timeoutMs: limits.requestTimeoutMs,
              maxBodyBytes: limits.maxBodyBytes,
              bodyMode,
              signal: controller.signal,
              yardCode: page.yardCode,
            })
            .pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  clearTimeout(timeoutHandle);
                }),
              ),
            ),
        );

        let failure: TransportFailure | null = null;
        let rawResponse: TransportRawResponse | null = null;

        if (Result.isFailure(result)) {
          failure = result.failure;
        } else {
          rawResponse = result.success;
          session.cookieJar.captureFromHeaders(rawResponse.finalUrl, rawResponse.headers);
          failure = classifyHttpResponse(rawResponse, page.url, limits, now());
        }

        if (failure !== null) {
          const delayMs = retryDelayForFailure(failure, attempt, limits);

          if (delayMs === null) {
            return yield* Effect.fail(failure);
          }

          const remainingBudgetMs = limits.chunkWorkBudgetMs - (now() - session.chunkStartedAt);

          if (delayMs >= remainingBudgetMs) {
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
          return yield* Effect.fail(
            TransportFailure.NetworkError({
              url: page.url,
              detail: `No response produced for ${page.url}.`,
            }),
          );
        }

        const fetchedAt = now();
        const cache = extractCacheMetadata(rawResponse.headers);
        const contentType = getHeaderCaseInsensitive(rawResponse.headers, "content-type");

        const sha256 =
          rawResponse.body instanceof ReadableStream
            ? sha256Text(`stream:${rawResponse.finalUrl}:${rawResponse.bytes}:${fetchedAt}`)
            : sha256Text(rawResponse.body);

        return {
          finalUrl: rawResponse.finalUrl,
          status: rawResponse.status,
          fetchedAt,
          cache,
          contentType,
          bytes: rawResponse.bytes,
          sha256,
          body: rawResponse.body,
        };
      }
    });
  },
} as const;
