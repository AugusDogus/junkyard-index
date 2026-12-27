import { Effect } from "effect";
import { ENGINE_LIMITS, type ResolvedEngineLimits } from "./limits.ts";
import {
  TransportFailure,
  type HeaderRecord,
  type TransportAdapter,
  type TransportRawResponse,
} from "./transport.ts";

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

/** Thrown when a streamed body is cut off by our own chunk wall budget (never blamed on the yard). */
export class ChunkWallBudgetStreamError extends Error {
  readonly url: string;

  constructor(url: string) {
    super(`Stream body paused by chunk wall budget for ${url}.`);
    this.name = "ChunkWallBudgetStreamError";
    this.url = url;
  }
}

const SENSITIVE_REDIRECT_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "x-api-key",
  "cookie",
]);

const MAX_REDIRECT_HOPS = 5;

export function getHeaderCaseInsensitive(headers: HeaderRecord, target: string): string | null {
  const lower = target.toLowerCase();

  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v;
  }

  return null;
}

export function hostOf(url: string): string | null {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return null;
  }
}

export function parseRetryAfterMs(headerValue: string | null, nowMs: number): number | null {
  const trimmed = headerValue?.trim() ?? "";

  if (trimmed.length === 0) return null;

  if (/^\d+$/.test(trimmed)) {
    const s = Number(trimmed);

    return Number.isFinite(s) && s >= 0
      ? Math.min(s * 1_000, ENGINE_LIMITS.retryAfterHeaderCeilingMs)
      : null;
  }

  const parsed = Date.parse(trimmed);

  return Number.isNaN(parsed)
    ? null
    : Math.min(Math.max(0, parsed - nowMs), ENGINE_LIMITS.retryAfterHeaderCeilingMs);
}

export function computeDeferredCooldownMs(
  retryAfterMs: number | null,
  limits: ResolvedEngineLimits,
): number {
  const fallback = Math.min(60_000, limits.retryAfterDeferCapMs);

  return retryAfterMs === null
    ? fallback
    : Math.max(1_000, Math.min(retryAfterMs, limits.retryAfterDeferCapMs));
}

export interface CookieJar {
  readonly captureFromHeaders: (
    url: string,
    headers: HeaderRecord,
    setCookies?: readonly string[],
  ) => void;
  readonly headerFor: (url: string) => string | null;
}

export function createCookieJar(): CookieJar {
  const byOrigin = new Map<string, Map<string, string>>();

  const originOf = (url: string) => {
    try {
      return new URL(url).origin;
    } catch {
      return url;
    }
  };

  const ingest = (origin: string, raw: string) => {
    const pair = raw.split(";")[0]?.trim() ?? "";
    const eq = pair.indexOf("=");

    if (eq <= 0) return;

    const name = pair.slice(0, eq).trim();

    if (name.length === 0) return;

    const jar = byOrigin.get(origin) ?? new Map<string, string>();
    jar.set(name, pair.slice(eq + 1).trim());
    byOrigin.set(origin, jar);
  };

  return {
    captureFromHeaders(url, headers, setCookies) {
      const origin = originOf(url);

      if (setCookies !== undefined && setCookies.length > 0) {
        for (const c of setCookies) ingest(origin, c);

        return;
      }

      for (const [k, v] of Object.entries(headers)) {
        if (k.toLowerCase() === "set-cookie") {
          for (const seg of v.split(/,(?=\s*[^;=,\s]+=)/)) ingest(origin, seg);
        }
      }
    },

    headerFor(url) {
      const jar = byOrigin.get(originOf(url));

      return jar === undefined || jar.size === 0
        ? null
        : [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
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
  const lastByLane = new Map<string, number>();

  return {
    waitTurn: (lane, spacingMs, now, sleep) =>
      Effect.gen(function* () {
        const last = spacingMs > 0 ? lastByLane.get(lane) : undefined;

        if (last !== undefined && now() - last < spacingMs)
          yield* sleep(spacingMs - (now() - last));
        lastByLane.set(lane, now());
      }),
  };
}

type StreamChunk = Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]>>;

async function readChunkWithAbort<E>(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
  makeError: () => E,
): Promise<StreamChunk> {
  if (signal.aborted) {
    void reader.cancel();
    throw makeError();
  }

  let onAbort: (() => void) | null = null;

  const aborted = new Promise<never>((_r, reject) => {
    onAbort = () => {
      reject(makeError());
      void reader.cancel();
    };

    signal.addEventListener("abort", onAbort, { once: true });
  });

  try {
    const step = await Promise.race([reader.read(), aborted]);

    if (signal.aborted) throw makeError();

    return step;
  } finally {
    if (onAbort !== null) signal.removeEventListener("abort", onAbort);
  }
}

export function wrapDeadlineCappedStream(
  source: ReadableStream<Uint8Array>,
  url: string,
  maxBodyBytes: number,
  signal: AbortSignal,
  budgetCapped: boolean,
  onDone?: () => void,
): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  let seen = 0;
  let done = false;

  const finish = () => {
    if (done) return;
    done = true;
    onDone?.();
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      let step: StreamChunk;

      try {
        step = await readChunkWithAbort(reader, signal, () =>
          budgetCapped
            ? new ChunkWallBudgetStreamError(url)
            : new Error(`Stream body timed out for ${url}.`),
        );
      } catch (err) {
        finish();
        controller.error(err);

        return;
      }

      if (step.done) {
        finish();
        controller.close();

        return;
      }

      seen += step.value.byteLength;

      if (seen > maxBodyBytes) {
        await reader.cancel();
        finish();
        controller.error(
          new Error(`Response stream exceeded ${maxBodyBytes} byte cap for ${url}.`),
        );

        return;
      }

      controller.enqueue(step.value);
    },
    async cancel() {
      finish();
      await reader.cancel();
    },
  });
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export function createHttpTransportAdapter(
  fetchImpl: FetchLike = globalThis.fetch,
): TransportAdapter {
  return {
    kind: "http",
    name: "default-http",
    send: (request) =>
      Effect.gen(function* () {
        let url = request.url;
        let method = request.method;
        let body = request.body;
        let headers = request.headers;
        const initialHost = hostOf(request.url);
        let response: Response | null = null;

        for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
          const init: RequestInit = { method, headers, signal: request.signal, redirect: "manual" };

          if (body !== undefined) init.body = body;

          const res = yield* Effect.tryPromise({
            try: () => fetchImpl(url, init),
            catch: (cause) =>
              request.signal.aborted
                ? TransportFailure.Timeout({
                    timeoutMs: request.timeoutMs,
                    url,
                    detail: `Request timed out after ${request.timeoutMs} ms.`,
                  })
                : TransportFailure.NetworkError({
                    url,
                    detail: cause instanceof Error ? cause.message : String(cause),
                  }),
          });

          if (!REDIRECT_STATUSES.has(res.status)) {
            response = res;
            break;
          }

          const location = res.headers.get("location");

          if (location === null || hop === MAX_REDIRECT_HOPS) {
            return yield* Effect.fail(
              TransportFailure.UnexpectedRedirect({
                fromUrl: request.url,
                finalUrl: location ?? url,
                detail: `Redirect limit or missing Location header from ${url}.`,
              }),
            );
          }

          const nextUrl = new URL(location, url).href;

          if (hostOf(nextUrl) !== initialHost) {
            if (request.allowCrossHostRedirect !== true) {
              return yield* Effect.fail(
                TransportFailure.UnexpectedRedirect({
                  fromUrl: request.url,
                  finalUrl: nextUrl,
                  detail: `Blocked cross-host redirect from ${request.url} to ${nextUrl}.`,
                }),
              );
            }

            headers = Object.fromEntries(
              Object.entries(headers).filter(
                ([k]) => !SENSITIVE_REDIRECT_HEADERS.has(k.toLowerCase()),
              ),
            );
          }

          if (res.status === 303) {
            method = "GET";
            body = undefined;
          }

          url = nextUrl;
        }

        if (response === null) {
          return yield* Effect.fail(
            TransportFailure.NetworkError({ url: request.url, detail: `No HTTP response.` }),
          );
        }

        const headerPairs: [string, string][] = [];
        response.headers.forEach((v, k) => headerPairs.push([k.toLowerCase(), v]));
        const resHeaders: HeaderRecord = Object.fromEntries(headerPairs);

        const setCookies =
          "getSetCookie" in response.headers && response.headers.getSetCookie().length > 0
            ? response.headers.getSetCookie()
            : (response.headers.get("set-cookie")?.split(/,(?=\s*[^;=,\s]+=)/) ?? []);

        const finalUrl = response.url.length > 0 ? response.url : url;

        if (request.bodyMode === "stream") {
          const rawLen = getHeaderCaseInsensitive(resHeaders, "content-length")?.trim() ?? "";
          const declared = /^\d+$/.test(rawLen) ? Number(rawLen) : 0;

          if (declared > request.maxBodyBytes) {
            return yield* Effect.fail(
              TransportFailure.TruncatedBody({
                maxBodyBytes: request.maxBodyBytes,
                receivedBytes: declared,
                url: finalUrl,
                detail: `Declared Content-Length ${declared} exceeds ${request.maxBodyBytes} byte cap.`,
              }),
            );
          }

          const raw: TransportRawResponse = {
            status: response.status,
            finalUrl,
            headers: resHeaders,
            setCookies,
            body: response.body ?? new ReadableStream<Uint8Array>({ start: (c) => c.close() }),
            bytes: declared,
          };

          return raw;
        }

        const makeTimeout = () =>
          TransportFailure.Timeout({
            timeoutMs: request.timeoutMs,
            url: finalUrl,
            detail: `Response body timed out after ${request.timeoutMs} ms.`,
          });

        const read = yield* Effect.tryPromise({
          try: async () => {
            if (response.body === null) return { text: "", bytes: 0 };
            const reader = response.body.getReader();
            const chunks: Uint8Array[] = [];
            let total = 0;

            for (;;) {
              const step = await readChunkWithAbort(reader, request.signal, makeTimeout);

              if (step.done) break;
              total += step.value.byteLength;

              if (total > request.maxBodyBytes) {
                await reader.cancel();
                throw TransportFailure.TruncatedBody({
                  maxBodyBytes: request.maxBodyBytes,
                  receivedBytes: total,
                  url: finalUrl,
                  detail: `Response body exceeded ${request.maxBodyBytes} byte limit.`,
                });
              }

              chunks.push(step.value);
            }

            return { text: Buffer.concat(chunks).toString("utf8"), bytes: total };
          },
          catch: (cause) =>
            TransportFailure.$is("TruncatedBody")(cause) || TransportFailure.$is("Timeout")(cause)
              ? cause
              : request.signal.aborted
                ? makeTimeout()
                : TransportFailure.NetworkError({
                    url: finalUrl,
                    detail: cause instanceof Error ? cause.message : String(cause),
                  }),
        });

        return {
          status: response.status,
          finalUrl,
          headers: resHeaders,
          setCookies,
          body: read.text,
          bytes: read.bytes,
        };
      }),
  };
}
