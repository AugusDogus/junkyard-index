import { Effect, Predicate, Schema } from "effect";

const YARD_DOCUMENT_CACHE_TTL_SECONDS = 300;
const YARD_DOCUMENT_CACHE_ORIGIN = "https://yard-document-cache.internal/v1";

/** Served only when the inventory read fails, so it outlives the fresh copy. */
const LAST_GOOD_YARD_DOCUMENT_TTL_SECONDS = 3 * 86_400;
const LAST_GOOD_YARD_DOCUMENT_ORIGIN = "https://yard-document-cache.internal/last-good/v1";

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

function yardDocumentCacheKey(yardPath: string, origin = YARD_DOCUMENT_CACHE_ORIGIN): Request {
  const normalized = yardPath.startsWith("/") ? yardPath : `/${yardPath}`;

  return new Request(`${origin}${normalized}`, { method: "GET" });
}

function readDocument(key: Request, cache: EdgeCacheLike | null): Effect.Effect<string | null> {
  if (!cache) return Effect.succeed(null);

  return Effect.tryPromise({
    try: async () => {
      const hit = await cache.match(key);

      if (!hit || hit.status !== 200) return null;

      return hit.text();
    },
    catch: () => null,
  }).pipe(Effect.catch(() => Effect.succeed(null)));
}

function writeDocument(
  key: Request,
  jsonText: string,
  ttlSeconds: number,
  cache: EdgeCacheLike,
): Effect.Effect<void> {
  return Effect.tryPromise({
    try: () =>
      cache.put(
        key,
        new Response(jsonText, {
          status: 200,
          headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": `public, max-age=${ttlSeconds}`,
          },
        }),
      ),
    catch: () => undefined,
  }).pipe(Effect.asVoid, Effect.ignore);
}

export function readCachedYardDocument(
  yardPath: string,
  cache: EdgeCacheLike | null = defaultEdgeCache(),
): Effect.Effect<string | null> {
  return readDocument(yardDocumentCacheKey(yardPath), cache);
}

/** The newest document stored for this yard in the last three days, for when
 * the inventory read fails. */
export function readLastGoodYardDocument(
  yardPath: string,
  cache: EdgeCacheLike | null = defaultEdgeCache(),
): Effect.Effect<string | null> {
  return readDocument(yardDocumentCacheKey(yardPath, LAST_GOOD_YARD_DOCUMENT_ORIGIN), cache);
}

export function writeCachedYardDocument(
  yardPath: string,
  jsonText: string,
  cache: EdgeCacheLike | null = defaultEdgeCache(),
): Effect.Effect<void> {
  if (!cache || !jsonText) return Effect.void;

  return Effect.all(
    [
      writeDocument(
        yardDocumentCacheKey(yardPath),
        jsonText,
        YARD_DOCUMENT_CACHE_TTL_SECONDS,
        cache,
      ),
      writeDocument(
        yardDocumentCacheKey(yardPath, LAST_GOOD_YARD_DOCUMENT_ORIGIN),
        jsonText,
        LAST_GOOD_YARD_DOCUMENT_TTL_SECONDS,
        cache,
      ),
    ],
    { concurrency: 2, discard: true },
  );
}

/** Reads a yard's inventory, surviving a brief database failure: a 5xx answer
 * falls back to the last good document, or one more read when there is none. */
export function readYardWithFallback<A extends { readonly status: number }, E, R>(
  read: Effect.Effect<A, E, R>,
  lastGood: Effect.Effect<string | null>,
): Effect.Effect<
  | { readonly kind: "read"; readonly lookup: A }
  | { readonly kind: "lastGood"; readonly json: string },
  E,
  R
> {
  return Effect.gen(function* () {
    const lookup = yield* read;

    if (lookup.status < 500) return { kind: "read" as const, lookup };

    const json = yield* lastGood;

    if (json !== null) return { kind: "lastGood" as const, json };

    return { kind: "read" as const, lookup: yield* read };
  });
}
