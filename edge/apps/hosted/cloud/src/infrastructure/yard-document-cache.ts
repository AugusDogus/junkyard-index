import { Effect, Predicate, Schema } from "effect";

const YARD_DOCUMENT_CACHE_TTL_SECONDS = 300;
const YARD_DOCUMENT_CACHE_ORIGIN = "https://yard-document-cache.internal/v1";

interface EdgeCacheLike {
  readonly match: (request: Request) => Promise<Response | undefined>;
  readonly put: (request: Request, response: Response) => Promise<void>;
}

const EdgeCacheSchema = Schema.declare(
  (value): value is EdgeCacheLike =>
    Predicate.isObject(value) &&
    Predicate.hasProperty(value, "match") &&
    Predicate.isFunction(value.match) &&
    Predicate.hasProperty(value, "put") &&
    Predicate.isFunction(value.put),
);

const isEdgeCache = Schema.is(EdgeCacheSchema);

function defaultEdgeCache(): EdgeCacheLike | null {
  if (!Predicate.hasProperty(globalThis, "caches")) return null;

  const cacheStorage = globalThis.caches;

  if (!Predicate.hasProperty(cacheStorage, "default")) return null;

  return isEdgeCache(cacheStorage.default) ? cacheStorage.default : null;
}

function yardDocumentCacheKey(yardPath: string): Request {
  const normalized = yardPath.startsWith("/") ? yardPath : `/${yardPath}`;

  return new Request(`${YARD_DOCUMENT_CACHE_ORIGIN}${normalized}`, { method: "GET" });
}

export function readCachedYardDocument(
  yardPath: string,
  cache: EdgeCacheLike | null = defaultEdgeCache(),
): Effect.Effect<string | null> {
  if (!cache) return Effect.succeed(null);

  return Effect.tryPromise({
    try: async () => {
      const hit = await cache.match(yardDocumentCacheKey(yardPath));

      if (!hit || hit.status !== 200) return null;

      return hit.text();
    },
    catch: () => null,
  }).pipe(Effect.catch(() => Effect.succeed(null)));
}

export function writeCachedYardDocument(
  yardPath: string,
  jsonText: string,
  cache: EdgeCacheLike | null = defaultEdgeCache(),
): Effect.Effect<void> {
  if (!cache || !jsonText) return Effect.void;

  return Effect.tryPromise({
    try: () =>
      cache.put(
        yardDocumentCacheKey(yardPath),
        new Response(jsonText, {
          status: 200,
          headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": `public, max-age=${YARD_DOCUMENT_CACHE_TTL_SECONDS}`,
          },
        }),
      ),
    catch: () => undefined,
  }).pipe(Effect.asVoid, Effect.ignore);
}
