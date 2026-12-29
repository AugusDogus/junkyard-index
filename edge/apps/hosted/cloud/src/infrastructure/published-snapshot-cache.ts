import { gunzipSync, gzipSync } from "node:zlib";
import { RuntimeContext } from "alchemy";
import { Effect, Option, Predicate, Schema } from "effect";

export const PAGE_CACHE_PREFIX = "page-cache/v1/";

const SNAPSHOT_CACHE_ORIGIN = "https://published-snapshot-cache.internal/";
const DEFAULT_SNAPSHOT_EDGE_TTL_SECONDS = 86_400;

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

function defaultEdgeCache(): EdgeCache | null {
  return Predicate.hasProperty(globalThis, "caches") &&
    Predicate.hasProperty(globalThis.caches, "default") &&
    isEdgeCache(globalThis.caches.default)
    ? globalThis.caches.default
    : null;
}

export function hasDefaultEdgeCache(): boolean {
  return defaultEdgeCache() !== null;
}

function documentKey(path: string, origin: string): Request {
  return new Request(`${origin}${path.startsWith("/") ? path : `/${path}`}`, { method: "GET" });
}

function matchEdge<A>(
  key: Request,
  cache: EdgeCache | null,
  read: (response: Response) => Promise<A>,
): Effect.Effect<A | null> {
  if (!cache) return Effect.succeed(null);

  return Effect.tryPromise({
    try: async () => {
      const hit = await cache.match(key);

      if (!hit) return null;

      if (hit.status === 200) return read(hit);

      await hit.body?.cancel().catch(() => undefined);

      return null;
    },
    catch: () => null,
  }).pipe(Effect.catch(() => Effect.succeed(null)));
}

function writeEdge(
  key: Request,
  body: string | Uint8Array<ArrayBuffer>,
  contentType: string,
  ttlSeconds: number,
  cache: EdgeCache | null,
): Effect.Effect<void> {
  if (!cache) return Effect.void;

  return Effect.tryPromise({
    try: () =>
      cache.put(
        key,
        new Response(body, {
          status: 200,
          headers: {
            "content-type": contentType,
            "cache-control": `public, max-age=${ttlSeconds}`,
          },
        }),
      ),
    catch: () => undefined,
  }).pipe(Effect.asVoid, Effect.ignore);
}

/** Reusable fresh + last-good edge cache for rendered page documents (yard and directory pages). */
export function createDocumentEdgeCache(config: {
  readonly freshOrigin: string;
  readonly lastGoodOrigin: string;
  readonly freshTtlSeconds: number;
  readonly lastGoodTtlSeconds: number;
  readonly contentType: string;
}) {
  const targets = [
    [config.freshOrigin, config.freshTtlSeconds],
    [config.lastGoodOrigin, config.lastGoodTtlSeconds],
  ] as const;

  return {
    read: (path: string, cache: EdgeCache | null = defaultEdgeCache()) =>
      matchEdge(documentKey(path, config.freshOrigin), cache, (res) => res.text()),
    readLastGood: (path: string, cache: EdgeCache | null = defaultEdgeCache()) =>
      matchEdge(documentKey(path, config.lastGoodOrigin), cache, (res) => res.text()),
    write: (path: string, body: string, cache: EdgeCache | null = defaultEdgeCache()) =>
      !cache || !body
        ? Effect.void
        : Effect.all(
            targets.map(([origin, ttl]) =>
              writeEdge(documentKey(path, origin), body, config.contentType, ttl, cache),
            ),
            { concurrency: 2, discard: true },
          ),
  } as const;
}

export interface SnapshotBucket {
  readonly get: (
    key: string,
  ) => Effect.Effect<
    { readonly bytes: () => Effect.Effect<Uint8Array, unknown, RuntimeContext> } | null,
    unknown,
    RuntimeContext
  >;
  readonly put: (
    key: string,
    value: Uint8Array,
    options?: { readonly httpMetadata?: { readonly contentType?: string } },
  ) => Effect.Effect<unknown, unknown, RuntimeContext>;
}

interface PublishedSnapshotKey {
  readonly namespace: string;
  readonly entity: string;
  readonly version: string;
}

function objectKey(spec: PublishedSnapshotKey): string {
  const entity = spec.entity.split("/").filter(Boolean).map(encodeURIComponent).join("/");

  return `${PAGE_CACHE_PREFIX}${encodeURIComponent(spec.namespace)}/${entity}/${encodeURIComponent(spec.version)}.json.gz`;
}

function edgeRequest(spec: PublishedSnapshotKey): Request {
  return new Request(`${SNAPSHOT_CACHE_ORIGIN}${objectKey(spec)}`, { method: "GET" });
}

function decodeGzip<A>(
  bytes: Uint8Array,
  decode: (jsonText: string) => Option.Option<A>,
): Option.Option<A> {
  try {
    return decode(gunzipSync(bytes).toString("utf8"));
  } catch {
    return Option.none();
  }
}

function jsonDecoder<A>(schema: Schema.Decoder<A, never>): (jsonText: string) => Option.Option<A> {
  const decode = Schema.decodeUnknownOption(schema);

  return (jsonText) => {
    try {
      return decode(JSON.parse(jsonText));
    } catch {
      return Option.none();
    }
  };
}

/**
 * Finished-data-only per-isolate LRU (zero cross-request promises or shared I/O) in front of
 * Cloudflare Cache API and R2. Each request owns 100% of its I/O context; cache/R2 errors fail open.
 */
function createStore<A>(maxMemoryEntries = 2) {
  const memory = new Map<string, A>();

  const remember = (key: string, value: A): void => {
    if (maxMemoryEntries <= 0) return;

    memory.delete(key);
    memory.set(key, value);

    if (memory.size > maxMemoryEntries) {
      const oldest = memory.keys().next().value;

      if (oldest !== undefined) memory.delete(oldest);
    }
  };

  return {
    readOrPopulate: <E, R>(options: {
      readonly key: PublishedSnapshotKey;
      readonly decode: (jsonText: string) => Option.Option<A>;
      readonly load: Effect.Effect<{ readonly value: A; readonly json: string }, E, R>;
      readonly shouldStore?: (value: A) => boolean;
      readonly bucket?: SnapshotBucket | null;
      readonly edgeCache?: EdgeCache | null;
      readonly edgeTtlSeconds?: number;
    }): Effect.Effect<A, E, R> =>
      Effect.gen(function* () {
        const bucket = options.bucket ?? null;
        const edgeCache = options.edgeCache === undefined ? defaultEdgeCache() : options.edgeCache;

        if (bucket === null && edgeCache === null) return (yield* options.load).value;

        const r2Key = objectKey(options.key);
        const memHit = memory.get(r2Key);

        if (memHit !== undefined) {
          remember(r2Key, memHit);

          return memHit;
        }

        const ttl = options.edgeTtlSeconds ?? DEFAULT_SNAPSHOT_EDGE_TTL_SECONDS;
        const cacheKey = edgeRequest(options.key);

        const edgeBytes = yield* matchEdge(cacheKey, edgeCache, (res) =>
          res.arrayBuffer().then((buf) => new Uint8Array(buf)),
        );

        const edgeHit = edgeBytes ? decodeGzip(edgeBytes, options.decode) : Option.none<A>();

        if (Option.isSome(edgeHit)) {
          remember(r2Key, edgeHit.value);

          return edgeHit.value;
        }

        const r2Bytes = bucket
          ? yield* bucket.get(r2Key).pipe(
              Effect.flatMap((object) => (object ? object.bytes() : Effect.succeed(null))),
              Effect.provide(RuntimeContext.phantom),
              Effect.catch(() => Effect.succeed(null)),
            )
          : null;

        const r2Hit = r2Bytes ? decodeGzip(r2Bytes, options.decode) : Option.none<A>();

        if (Option.isSome(r2Hit) && r2Bytes !== null) {
          remember(r2Key, r2Hit.value);

          yield* writeEdge(
            cacheKey,
            Uint8Array.from(r2Bytes),
            "application/octet-stream",
            ttl,
            edgeCache,
          );

          return r2Hit.value;
        }

        const { value, json } = yield* options.load;

        if (options.shouldStore && !options.shouldStore(value)) return value;

        remember(r2Key, value);

        const encoded = yield* Effect.try(() => Uint8Array.from(gzipSync(json))).pipe(
          Effect.orElseSucceed(() => null),
        );

        if (encoded !== null) {
          const putBucket = bucket
            ? bucket
                .put(r2Key, encoded, { httpMetadata: { contentType: "application/gzip" } })
                .pipe(Effect.provide(RuntimeContext.phantom), Effect.asVoid, Effect.ignore)
            : Effect.void;

          yield* Effect.all(
            [putBucket, writeEdge(cacheKey, encoded, "application/octet-stream", ttl, edgeCache)],
            { concurrency: 2, discard: true },
          );
        }

        return value;
      }),
  } as const;
}

export type SnapshotStore<A> = ReturnType<typeof createStore<A>>;

export const PublishedSnapshotCache = {
  key: objectKey,
  edgeRequest,
  jsonDecoder,
  createStore,
} as const;
