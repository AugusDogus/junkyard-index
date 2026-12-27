import { Effect } from "effect";
import { ENGINE_LIMITS, type ResolvedEngineLimits } from "./limits.ts";
import {
  TransportFailure,
  type HeaderRecord,
  type TransportAdapter,
  type TransportRawResponse,
} from "./transport.ts";

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

const SENSITIVE_REDIRECT_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "x-api-key",
  "cookie",
]);

const MAX_REDIRECT_HOPS = 5;

export function getHeaderCaseInsensitive(headers: HeaderRecord, target: string): string | null {
  const lower = target.toLowerCase();

  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value;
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

function stripSensitiveCrossHostHeaders(headers: HeaderRecord): HeaderRecord {
  return Object.fromEntries(
    Object.entries(headers).filter(([key]) => !SENSITIVE_REDIRECT_HEADERS.has(key.toLowerCase())),
  );
}

export function parseRetryAfterMs(headerValue: string | null, nowMs: number): number | null {
  const trimmed = headerValue?.trim() ?? "";

  if (trimmed.length === 0) return null;

  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);

    return Number.isFinite(seconds) && seconds >= 0
      ? Math.min(seconds * 1_000, ENGINE_LIMITS.retryAfterHeaderCeilingMs)
      : null;
  }

  const parsedDateMs = Date.parse(trimmed);

  return Number.isNaN(parsedDateMs)
    ? null
    : Math.min(Math.max(0, parsedDateMs - nowMs), ENGINE_LIMITS.retryAfterHeaderCeilingMs);
}

export function computeDeferredCooldownMs(
  retryAfterMs: number | null,
  limits: ResolvedEngineLimits,
): number {
  const fallbackMs = Math.min(60_000, limits.retryAfterDeferCapMs);

  return retryAfterMs === null
    ? fallbackMs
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
  const cookiesByOrigin = new Map<string, Map<string, string>>();

  const originKey = (url: string): string => {
    try {
      return new URL(url).origin;
    } catch {
      return url;
    }
  };

  const ingest = (origin: string, raw: string) => {
    const pair = raw.split(";")[0]?.trim() ?? "";
    const eqIdx = pair.indexOf("=");

    if (eqIdx <= 0) return;

    const name = pair.slice(0, eqIdx).trim();

    if (name.length === 0) return;

    let jar = cookiesByOrigin.get(origin);

    if (jar === undefined) {
      jar = new Map();
      cookiesByOrigin.set(origin, jar);
    }

    jar.set(name, pair.slice(eqIdx + 1).trim());
  };

  return {
    captureFromHeaders(url, headers, setCookies) {
      const origin = originKey(url);

      if (setCookies !== undefined && setCookies.length > 0) {
        for (const cookie of setCookies) ingest(origin, cookie);

        return;
      }

      for (const [key, value] of Object.entries(headers)) {
        if (key.toLowerCase() !== "set-cookie") continue;

        for (const segment of value.split(/,(?=\s*[^;=,\s]+=)/)) ingest(origin, segment);
      }
    },

    headerFor(url) {
      const jar = cookiesByOrigin.get(originKey(url));

      return jar === undefined || jar.size === 0
        ? null
        : [...jar.entries()].map(([name, val]) => `${name}=${val}`).join("; ");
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
        const last = spacingMs > 0 ? lastRequestByLane.get(laneKey) : undefined;

        if (last !== undefined && now() - last < spacingMs) {
          yield* sleep(spacingMs - (now() - last));
        }

        lastRequestByLane.set(laneKey, now());
      });
    },
  };
}

function headersToRecord(headers: Headers): HeaderRecord {
  const pairs: [string, string][] = [];

  headers.forEach((value, key) => {
    pairs.push([key.toLowerCase(), value]);
  });

  return Object.fromEntries(pairs);
}

function readSetCookies(headers: Headers): readonly string[] {
  if ("getSetCookie" in headers) {
    const list = headers.getSetCookie();

    if (list.length > 0) return list;
  }

  const single = headers.get("set-cookie");

  return single !== null ? single.split(/,(?=\s*[^;=,\s]+=)/) : [];
}

type StreamChunkResult = Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]>>;

async function readChunkWithAbort<E>(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
  makeAbortError: () => E,
): Promise<StreamChunkResult> {
  if (signal.aborted) {
    void reader.cancel();
    throw makeAbortError();
  }

  let onAbort: (() => void) | null = null;

  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      reject(makeAbortError());
      void reader.cancel();
    };

    signal.addEventListener("abort", onAbort, { once: true });
  });

  try {
    const step = await Promise.race([reader.read(), abortPromise]);

    if (signal.aborted) throw makeAbortError();

    return step;
  } finally {
    if (onAbort !== null) signal.removeEventListener("abort", onAbort);
  }
}

function readTextWithCap(
  response: Response,
  url: string,
  maxBodyBytes: number,
  timeoutMs: number,
  signal: AbortSignal,
): Effect.Effect<{ readonly text: string; readonly bytes: number }, TransportFailure> {
  const makeTimeout = () =>
    TransportFailure.Timeout({
      timeoutMs,
      url,
      detail: `Response body timed out after ${timeoutMs} ms.`,
    });

  return Effect.tryPromise({
    try: async () => {
      if (response.body === null) return { text: "", bytes: 0 };

      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let totalBytes = 0;

      for (;;) {
        const step = await readChunkWithAbort(reader, signal, makeTimeout);

        if (step.done) break;
        totalBytes += step.value.byteLength;

        if (totalBytes > maxBodyBytes) {
          await reader.cancel();
          throw TransportFailure.TruncatedBody({
            maxBodyBytes,
            receivedBytes: totalBytes,
            url,
            detail: `Response body exceeded ${maxBodyBytes} byte limit (${totalBytes} bytes).`,
          });
        }

        chunks.push(step.value);
      }

      return { text: Buffer.concat(chunks).toString("utf8"), bytes: totalBytes };
    },
    catch: (cause) => {
      if (TransportFailure.$is("TruncatedBody")(cause) || TransportFailure.$is("Timeout")(cause)) {
        return cause;
      }

      return signal.aborted
        ? makeTimeout()
        : TransportFailure.NetworkError({
            url,
            detail: cause instanceof Error ? cause.message : String(cause),
          });
    },
  });
}

export function wrapDeadlineCappedStream(
  source: ReadableStream<Uint8Array>,
  url: string,
  maxBodyBytes: number,
  signal: AbortSignal,
  onDone?: () => void,
): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  let seenBytes = 0;
  let finished = false;

  const finish = () => {
    if (finished) return;
    finished = true;
    onDone?.();
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      let step: StreamChunkResult;

      try {
        step = await readChunkWithAbort(
          reader,
          signal,
          () => new Error(`Stream body timed out for ${url}.`),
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

      seenBytes += step.value.byteLength;

      if (seenBytes > maxBodyBytes) {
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

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

export function createHttpTransportAdapter(
  fetchImpl: FetchLike = globalThis.fetch,
): TransportAdapter {
  return {
    kind: "http",
    name: "default-http",
    send(request) {
      return Effect.gen(function* () {
        let currentUrl = request.url;
        let currentMethod = request.method;
        let currentBody = request.body;
        let currentHeaders = request.headers;
        const initialHost = hostOf(request.url);
        let response: Response | null = null;

        for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
          const fetchInit: RequestInit = {
            method: currentMethod,
            headers: currentHeaders,
            signal: request.signal,
            redirect: "manual",
          };

          if (currentBody !== undefined) fetchInit.body = currentBody;

          const hopResponse = yield* Effect.tryPromise({
            try: () => fetchImpl(currentUrl, fetchInit),
            catch: (cause) =>
              request.signal.aborted
                ? TransportFailure.Timeout({
                    timeoutMs: request.timeoutMs,
                    url: currentUrl,
                    detail: `Request timed out after ${request.timeoutMs} ms.`,
                  })
                : TransportFailure.NetworkError({
                    url: currentUrl,
                    detail: cause instanceof Error ? cause.message : String(cause),
                  }),
          });

          if (!isRedirectStatus(hopResponse.status)) {
            response = hopResponse;
            break;
          }

          const location = hopResponse.headers.get("location");

          const failRedirect = (finalUrl: string, detail: string) =>
            Effect.fail(
              TransportFailure.UnexpectedRedirect({ fromUrl: request.url, finalUrl, detail }),
            );

          if (location === null || hop === MAX_REDIRECT_HOPS) {
            return yield* failRedirect(
              location ?? currentUrl,
              `Redirect limit or missing Location header from ${currentUrl}.`,
            );
          }

          const nextUrl = new URL(location, currentUrl).href;

          if (hostOf(nextUrl) !== initialHost) {
            if (request.allowCrossHostRedirect !== true) {
              return yield* failRedirect(
                nextUrl,
                `Blocked cross-host redirect from ${request.url} to ${nextUrl}.`,
              );
            }

            currentHeaders = stripSensitiveCrossHostHeaders(currentHeaders);
          }

          if (hopResponse.status === 303) {
            currentMethod = "GET";
            currentBody = undefined;
          }

          currentUrl = nextUrl;
        }

        if (response === null) {
          return yield* Effect.fail(
            TransportFailure.NetworkError({
              url: request.url,
              detail: `No HTTP response returned for ${request.url}.`,
            }),
          );
        }

        const headers = headersToRecord(response.headers);
        const setCookies = readSetCookies(response.headers);
        const finalUrl = response.url.length > 0 ? response.url : currentUrl;

        if (request.bodyMode === "stream") {
          const contentLengthHeader =
            getHeaderCaseInsensitive(headers, "content-length")?.trim() ?? "";

          const declaredBytes = /^\d+$/.test(contentLengthHeader) ? Number(contentLengthHeader) : 0;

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

          const raw: TransportRawResponse = {
            status: response.status,
            finalUrl,
            headers,
            setCookies,
            body: response.body ?? new ReadableStream<Uint8Array>({ start: (c) => c.close() }),
            bytes: declaredBytes,
          };

          return raw;
        }

        const read = yield* readTextWithCap(
          response,
          finalUrl,
          request.maxBodyBytes,
          request.timeoutMs,
          request.signal,
        );

        return {
          status: response.status,
          finalUrl,
          headers,
          setCookies,
          body: read.text,
          bytes: read.bytes,
        };
      });
    },
  };
}
