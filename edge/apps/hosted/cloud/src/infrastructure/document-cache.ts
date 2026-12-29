import { Effect, Predicate, Schema } from "effect";

const FRESH_SECONDS = 300;

/** Served only when a page cannot be built, so it outlives the fresh copy. */
const LAST_GOOD_SECONDS = 3 * 86_400;

export interface EdgeCache {
  readonly match: (request: Request) => Promise<Response | undefined>;
  readonly put: (request: Request, response: Response) => Promise<void>;
}

const isEdgeCache = Schema.is(
  Schema.declare(
    (value): value is EdgeCache =>
      Predicate.isObject(value) &&
      Predicate.hasProperty(value, "match") &&
      Predicate.isFunction(value.match) &&
      Predicate.hasProperty(value, "put") &&
      Predicate.isFunction(value.put),
  ),
);

export function defaultEdgeCache(): EdgeCache | null {
  return Predicate.hasProperty(globalThis, "caches") &&
    Predicate.hasProperty(globalThis.caches, "default") &&
    isEdgeCache(globalThis.caches.default)
    ? globalThis.caches.default
    : null;
}

const readCopy = (
  url: string,
  cache: EdgeCache | null = defaultEdgeCache(),
): Effect.Effect<string | null> =>
  Effect.tryPromise({
    try: async () => {
      const hit = await cache?.match(new Request(url));

      if (hit?.status === 200) return await hit.text();
      await hit?.body?.cancel().catch(() => undefined);

      return null;
    },
    catch: () => null,
  }).pipe(Effect.catch(() => Effect.succeed(null)));

/**
 * Two edge copies of a rendered page: one to serve for five minutes, one for an outage. Keys start
 * with a slash. Changing an address drops every last good copy, so a release would have no net.
 */
export const documentCache = (name: string, contentType: string) => {
  const fresh = (key: string) => `https://${name}.internal/v1${key}`;
  const lastGood = (key: string) => `https://${name}.internal/last-good/v1${key}`;

  return {
    read: (key: string, cache?: EdgeCache | null) => readCopy(fresh(key), cache),
    readLastGood: (key: string, cache?: EdgeCache | null) => readCopy(lastGood(key), cache),
    write: (
      keys: { readonly fresh: string; readonly lastGood: string },
      body: string,
      cache: EdgeCache | null = defaultEdgeCache(),
    ): Effect.Effect<void> =>
      Effect.forEach(
        cache && body
          ? [
              [fresh(keys.fresh), FRESH_SECONDS] as const,
              [lastGood(keys.lastGood), LAST_GOOD_SECONDS] as const,
            ]
          : [],
        ([url, seconds]) =>
          Effect.tryPromise({
            try: async () =>
              cache?.put(
                new Request(url),
                new Response(body, {
                  headers: {
                    "content-type": contentType,
                    "cache-control": `public, max-age=${seconds}`,
                  },
                }),
              ),
            catch: () => undefined,
          }).pipe(Effect.ignore),
        { concurrency: 2, discard: true },
      ),
  };
};

const yardDocuments = documentCache("yard-document-cache", "application/json; charset=utf-8");

export const readCachedYardDocument = yardDocuments.read;
export const readLastGoodYardDocument = yardDocuments.readLastGood;

export const writeCachedYardDocument = (path: string, body: string, cache?: EdgeCache | null) =>
  yardDocuments.write({ fresh: path, lastGood: path }, body, cache);

/** Reads a yard's document, surviving a brief storage failure: a 5xx answer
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
