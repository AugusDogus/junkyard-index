import { Effect, Predicate, Schema } from "effect";

const FRESH = { origin: "https://yard-document-cache.internal/v1", ttlSeconds: 300 };

/** Served only when the snapshot read fails, so it outlives the fresh copy. */
const LAST_GOOD = {
  origin: "https://yard-document-cache.internal/last-good/v1",
  ttlSeconds: 3 * 86_400,
};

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

const documentKey = (path: string, { origin }: typeof FRESH) =>
  new Request(origin + path, { method: "GET" });

const readFrom =
  (copy: typeof FRESH) =>
  (path: string, cache: EdgeCache | null = defaultEdgeCache()): Effect.Effect<string | null> =>
    Effect.tryPromise({
      try: async () => {
        const hit = await cache?.match(documentKey(path, copy));

        if (hit?.status === 200) return await hit.text();
        await hit?.body?.cancel().catch(() => undefined);

        return null;
      },
      catch: () => null,
    }).pipe(Effect.catch(() => Effect.succeed(null)));

export const readCachedYardDocument = readFrom(FRESH);
export const readLastGoodYardDocument = readFrom(LAST_GOOD);

export const writeCachedYardDocument = (
  path: string,
  body: string,
  cache: EdgeCache | null = defaultEdgeCache(),
): Effect.Effect<void> =>
  Effect.forEach(
    cache && body ? [FRESH, LAST_GOOD] : [],
    (copy) =>
      Effect.tryPromise({
        try: async () =>
          cache?.put(
            documentKey(path, copy),
            new Response(body, {
              headers: {
                "content-type": "application/json; charset=utf-8",
                "cache-control": `public, max-age=${copy.ttlSeconds}`,
              },
            }),
          ),
        catch: () => undefined,
      }).pipe(Effect.ignore),
    { concurrency: 2, discard: true },
  );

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
