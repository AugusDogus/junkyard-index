import { Effect, Predicate, Schema } from "effect";

const DIRECTORY_DOCUMENT_CACHE_TTL_SECONDS = 300;
const DIRECTORY_DOCUMENT_CACHE_ORIGIN = "https://directory-document-cache.internal/v1";

/** Served only when the R2 read fails, so it outlives the fresh 5-minute copy. */
const LAST_GOOD_DIRECTORY_DOCUMENT_TTL_SECONDS = 3 * 86_400;

const LAST_GOOD_DIRECTORY_DOCUMENT_ORIGIN =
  "https://directory-document-cache.internal/last-good/v1";

export interface DirectoryEdgeCache {
  readonly match: (request: Request) => Promise<Response | undefined>;
  readonly put: (request: Request, response: Response) => Promise<void>;
}

const EdgeCacheSchema = Schema.declare(
  (value): value is DirectoryEdgeCache =>
    Predicate.isObject(value) &&
    Predicate.hasProperty(value, "match") &&
    Predicate.isFunction(value.match) &&
    Predicate.hasProperty(value, "put") &&
    Predicate.isFunction(value.put),
);

const isEdgeCache = Schema.is(EdgeCacheSchema);

function defaultEdgeCache(): DirectoryEdgeCache | null {
  if (!Predicate.hasProperty(globalThis, "caches")) return null;

  const cacheStorage = globalThis.caches;

  if (!Predicate.hasProperty(cacheStorage, "default")) return null;

  return isEdgeCache(cacheStorage.default) ? cacheStorage.default : null;
}

function directoryCacheKey(
  buildGeneratedAt: number,
  path: string,
  origin = DIRECTORY_DOCUMENT_CACHE_ORIGIN,
): Request {
  const normalized = path.startsWith("/") ? path : `/${path}`;

  return new Request(`${origin}/${buildGeneratedAt}${normalized}`, { method: "GET" });
}

function readEntry(key: Request, cache: DirectoryEdgeCache | null): Effect.Effect<string | null> {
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

function writeEntry(
  key: Request,
  html: string,
  ttlSeconds: number,
  cache: DirectoryEdgeCache,
): Effect.Effect<void> {
  return Effect.tryPromise({
    try: () =>
      cache.put(
        key,
        new Response(html, {
          status: 200,
          headers: {
            "content-type": "text/html; charset=utf-8",
            "cache-control": `public, max-age=${ttlSeconds}`,
          },
        }),
      ),
    catch: () => undefined,
  }).pipe(Effect.asVoid, Effect.ignore);
}

export function readCachedDirectoryDocument(
  buildGeneratedAt: number,
  path: string,
  cache: DirectoryEdgeCache | null = defaultEdgeCache(),
): Effect.Effect<string | null> {
  return readEntry(directoryCacheKey(buildGeneratedAt, path), cache);
}

export function readLastGoodDirectoryDocument(
  buildGeneratedAt: number,
  path: string,
  cache: DirectoryEdgeCache | null = defaultEdgeCache(),
): Effect.Effect<string | null> {
  return readEntry(
    directoryCacheKey(buildGeneratedAt, path, LAST_GOOD_DIRECTORY_DOCUMENT_ORIGIN),
    cache,
  );
}

export function writeCachedDirectoryDocument(
  buildGeneratedAt: number,
  path: string,
  html: string,
  cache: DirectoryEdgeCache | null = defaultEdgeCache(),
): Effect.Effect<void> {
  if (!cache || !html) return Effect.void;

  return Effect.all(
    [
      writeEntry(
        directoryCacheKey(buildGeneratedAt, path),
        html,
        DIRECTORY_DOCUMENT_CACHE_TTL_SECONDS,
        cache,
      ),
      writeEntry(
        directoryCacheKey(buildGeneratedAt, path, LAST_GOOD_DIRECTORY_DOCUMENT_ORIGIN),
        html,
        LAST_GOOD_DIRECTORY_DOCUMENT_TTL_SECONDS,
        cache,
      ),
    ],
    { concurrency: 2, discard: true },
  );
}
