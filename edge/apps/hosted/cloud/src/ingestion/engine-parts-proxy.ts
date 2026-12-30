import { RuntimeContext } from "alchemy";
import { Cause, Effect, type Stream } from "effect";
import { isSafeR2Key } from "./autonomous-coordinator.ts";
import type { StreamingAutonomousBucket } from "./autonomous-do.ts";

export const MAX_ENGINE_PART_UPLOAD_BYTES = 32 * 1024 * 1024;
const ENGINE_PARTS_ROUTE_PREFIX = "/internal/engine-parts/";
const ENGINE_PARTS_KEY_PREFIX = "engine-parts/";
const OCTET_STREAM = "application/octet-stream";

/**
 * Extracts the raw pathname from `originalUrl` before `new URL(...)` collapses
 * dot-segments (`..`), so traversal attempts like `/internal/engine-parts/engine-parts/a/../b`
 * are caught and rejected instead of silently normalized.
 */
export function extractRawPathname(originalUrl: string): string {
  const afterScheme = originalUrl.indexOf("://");

  const pathStart =
    afterScheme >= 0 ? originalUrl.indexOf("/", afterScheme + 3) : originalUrl.indexOf("/");

  if (pathStart < 0) return "/";

  const queryIndex = originalUrl.indexOf("?", pathStart);
  const hashIndex = originalUrl.indexOf("#", pathStart);

  const end =
    queryIndex >= 0 && hashIndex >= 0
      ? Math.min(queryIndex, hashIndex)
      : queryIndex >= 0
        ? queryIndex
        : hashIndex >= 0
          ? hashIndex
          : originalUrl.length;

  return originalUrl.slice(pathStart, end);
}

/**
 * Validates that a request path targets `/internal/engine-parts/<key>` where
 * `<key>` is a safe R2 key strictly inside `engine-parts/`.
 */
export function parseEnginePartsProxyPath(rawPathname: string): string | null {
  if (!rawPathname.startsWith(ENGINE_PARTS_ROUTE_PREFIX)) return null;

  const key = rawPathname.slice(ENGINE_PARTS_ROUTE_PREFIX.length);

  if (
    !key.startsWith(ENGINE_PARTS_KEY_PREFIX) ||
    key.length <= ENGINE_PARTS_KEY_PREFIX.length ||
    !isSafeR2Key(key)
  ) {
    return null;
  }

  return key;
}

export type EnginePartsProxyResult =
  | {
      readonly status: 200;
      readonly body: Stream.Stream<Uint8Array, unknown>;
      readonly contentType: string;
    }
  | { readonly status: 204 | 401 | 404 }
  | {
      readonly status: 400 | 403 | 411 | 413 | 500;
      readonly body: { readonly error: string };
    };

export function handleEnginePartsProxyRequest<Err>(params: {
  readonly authorized: boolean;
  readonly method: "GET" | "PUT" | "DELETE";
  readonly rawPathname: string;
  readonly contentLengthHeader: string | undefined;
  readonly contentTypeHeader: string | undefined;
  readonly stream: Stream.Stream<Uint8Array, Err>;
  readonly bucket: StreamingAutonomousBucket;
}): Effect.Effect<EnginePartsProxyResult> {
  if (!params.authorized) return Effect.succeed({ status: 401 as const });

  const key = parseEnginePartsProxyPath(params.rawPathname);

  if (key === null) {
    return Effect.succeed({
      status: 403 as const,
      body: { error: "Rejected engine-parts R2 key." },
    });
  }

  if (params.method === "GET") {
    return params.bucket.get(key).pipe(
      Effect.provide(RuntimeContext.phantom),
      Effect.map((object): EnginePartsProxyResult =>
        object !== null
          ? {
              status: 200 as const,
              body: object.body,
              contentType: object.httpMetadata?.contentType ?? OCTET_STREAM,
            }
          : { status: 404 as const },
      ),
      Effect.catchCause((cause): Effect.Effect<EnginePartsProxyResult> =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("Failed to read engine part from R2 proxy", {
              key,
              cause: Cause.pretty(cause).slice(0, 300),
            }).pipe(
              Effect.as({
                status: 500 as const,
                body: { error: "R2 engine-parts read failed." },
              }),
            ),
      ),
    );
  }

  if (params.method === "DELETE") {
    return params.bucket.delete(key).pipe(
      Effect.provide(RuntimeContext.phantom),
      Effect.as({ status: 204 as const } satisfies EnginePartsProxyResult),
      Effect.catchCause((cause): Effect.Effect<EnginePartsProxyResult> =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("Failed to delete engine part from R2 proxy", {
              key,
              cause: Cause.pretty(cause).slice(0, 300),
            }).pipe(
              Effect.as({
                status: 500 as const,
                body: { error: "R2 engine-parts delete failed." },
              }),
            ),
      ),
    );
  }

  const rawLen = params.contentLengthHeader?.trim();

  if (!rawLen) {
    return Effect.succeed({
      status: 411 as const,
      body: { error: "Content-Length required." },
    });
  }

  const bytes = /^\d+$/u.test(rawLen) ? Number(rawLen) : Number.NaN;

  if (!Number.isSafeInteger(bytes) || bytes <= 0) {
    return Effect.succeed({
      status: 400 as const,
      body: { error: "Invalid Content-Length." },
    });
  }

  if (bytes > MAX_ENGINE_PART_UPLOAD_BYTES) {
    return Effect.succeed({
      status: 413 as const,
      body: { error: "Engine part exceeds 32 MiB." },
    });
  }

  return params.bucket
    .put(key, params.stream, {
      contentLength: bytes,
      httpMetadata: { contentType: params.contentTypeHeader?.trim() || "application/gzip" },
    })
    .pipe(
      Effect.provide(RuntimeContext.phantom),
      Effect.as({ status: 204 as const } satisfies EnginePartsProxyResult),
      Effect.catchCause((cause): Effect.Effect<EnginePartsProxyResult> =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("Failed to write engine part via R2 proxy", {
              key,
              cause: Cause.pretty(cause).slice(0, 300),
            }).pipe(
              Effect.as({
                status: 500 as const,
                body: { error: "R2 engine-parts write failed." },
              }),
            ),
      ),
    );
}
