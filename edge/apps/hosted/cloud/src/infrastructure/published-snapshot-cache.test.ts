import { describe, expect, it } from "bun:test";
import { Deferred, Effect, Fiber, Schema } from "effect";
import { DASHBOARD_ASSETS_LIFECYCLE_RULES } from "./dashboard-assets-bucket.ts";
import {
  PAGE_CACHE_PREFIX,
  PublishedSnapshotCache,
  createDocumentEdgeCache,
  type EdgeCache,
  type SnapshotBucket,
} from "./published-snapshot-cache.ts";

function memoryEdgeCache() {
  const entries = new Map<string, Response>();
  let matches = 0;
  let puts = 0;

  const cache: EdgeCache = {
    async match(request) {
      matches += 1;
      const stored = entries.get(request.url);

      return stored ? stored.clone() : undefined;
    },
    async put(request, response) {
      puts += 1;
      entries.set(request.url, response.clone());
    },
  };

  return { cache, entries, stats: () => ({ matches, puts }) };
}

function memoryBucket() {
  const objects = new Map<string, { readonly bytes: Uint8Array; readonly contentType?: string }>();
  let gets = 0;
  let puts = 0;

  const bucket: SnapshotBucket = {
    get: (key) =>
      Effect.sync(() => {
        gets += 1;
        const stored = objects.get(key);

        if (!stored) return null;

        return { bytes: () => Effect.succeed(stored.bytes) };
      }),
    put: (key, value, options) =>
      Effect.sync(() => {
        puts += 1;
        objects.set(key, {
          bytes: new Uint8Array(value),
          ...(options?.httpMetadata?.contentType
            ? { contentType: options.httpMetadata.contentType }
            : undefined),
        });
      }),
  };

  return { bucket, objects, stats: () => ({ gets, puts }) };
}

const SamplePayload = Schema.Struct({
  label: Schema.String,
  items: Schema.Array(Schema.Int),
});

const decodeSample = PublishedSnapshotCache.jsonDecoder(SamplePayload);

describe("PublishedSnapshotCache", () => {
  it("writes through to memory, R2, and edge on miss, then serves warm isolate and fresh-isolate edge hits", async () => {
    const storeA = PublishedSnapshotCache.createStore<typeof SamplePayload.Type>(2);
    const storeB = PublishedSnapshotCache.createStore<typeof SamplePayload.Type>(2);
    const edge = memoryEdgeCache();
    const r2 = memoryBucket();
    let loads = 0;

    const key = {
      namespace: "yards",
      entity: "calton/elkridge",
      version: "1798350000000-12605-abc12345",
    };

    const load = Effect.sync(() => {
      loads += 1;
      const value = { label: "v1", items: [1, 2, 3] };

      return { value, json: JSON.stringify(value) };
    });

    const first = await Effect.runPromise(
      storeA.readOrPopulate({
        key,
        decode: decodeSample,
        load,
        bucket: r2.bucket,
        edgeCache: edge.cache,
      }),
    );

    expect(first).toEqual({ label: "v1", items: [1, 2, 3] });
    expect(loads).toBe(1);
    expect(r2.stats()).toEqual({ gets: 1, puts: 1 });
    expect(edge.stats()).toEqual({ matches: 1, puts: 1 });

    const r2Key = PublishedSnapshotCache.key(key);
    expect(r2Key).toBe("page-cache/v1/yards/calton/elkridge/1798350000000-12605-abc12345.json.gz");
    expect(r2.objects.get(r2Key)?.contentType).toBe("application/gzip");

    const edgeEntry = [...edge.entries.values()][0];
    expect(edgeEntry?.headers.get("content-type")).toBe("application/octet-stream");
    expect(edgeEntry?.headers.get("cache-control")).toBe("public, max-age=86400");

    // Same isolate serves finished data straight from LRU with zero edge, R2, or DB I/O.
    const warmMemory = await Effect.runPromise(
      storeA.readOrPopulate({
        key,
        decode: decodeSample,
        load,
        bucket: r2.bucket,
        edgeCache: edge.cache,
      }),
    );

    expect(warmMemory).toBe(first);
    expect(loads).toBe(1);
    expect(r2.stats()).toEqual({ gets: 1, puts: 1 });
    expect(edge.stats()).toEqual({ matches: 1, puts: 1 });

    // A fresh isolate on the same POP hits edge cache with zero R2 or DB loads.
    const freshIsolate = await Effect.runPromise(
      storeB.readOrPopulate({
        key,
        decode: decodeSample,
        load,
        bucket: r2.bucket,
        edgeCache: edge.cache,
      }),
    );

    expect(freshIsolate).toEqual({ label: "v1", items: [1, 2, 3] });
    expect(loads).toBe(1);
    expect(r2.stats()).toEqual({ gets: 1, puts: 1 });
    expect(edge.stats()).toEqual({ matches: 2, puts: 1 });
  });

  it("bounds isolate memory to maxMemoryEntries LRU and never shares cross-request I/O promises", async () => {
    const store = PublishedSnapshotCache.createStore<typeof SamplePayload.Type>(2);
    const edge = memoryEdgeCache();
    const r2 = memoryBucket();
    let loads = 0;

    const loadLabel = (label: string) =>
      Effect.sync(() => {
        loads += 1;
        const value = { label, items: [loads] };

        return { value, json: JSON.stringify(value) };
      });

    const keyA = { namespace: "yards", entity: "yard/a", version: "1" };
    const keyB = { namespace: "yards", entity: "yard/b", version: "1" };
    const keyC = { namespace: "yards", entity: "yard/c", version: "1" };

    const a1 = await Effect.runPromise(
      store.readOrPopulate({
        key: keyA,
        decode: decodeSample,
        load: loadLabel("a"),
        bucket: r2.bucket,
        edgeCache: edge.cache,
      }),
    );

    await Effect.runPromise(
      store.readOrPopulate({
        key: keyB,
        decode: decodeSample,
        load: loadLabel("b"),
        bucket: r2.bucket,
        edgeCache: edge.cache,
      }),
    );

    // Touch A so B becomes least-recently-used, then insert C to evict B.
    const a2 = await Effect.runPromise(
      store.readOrPopulate({
        key: keyA,
        decode: decodeSample,
        load: loadLabel("a"),
        bucket: r2.bucket,
        edgeCache: edge.cache,
      }),
    );

    expect(a2).toBe(a1);

    await Effect.runPromise(
      store.readOrPopulate({
        key: keyC,
        decode: decodeSample,
        load: loadLabel("c"),
        bucket: r2.bucket,
        edgeCache: edge.cache,
      }),
    );

    const edgeMatchesBefore = edge.stats().matches;

    // A is still in isolate memory (0 edge matches), B was evicted and falls back to edge (1 match).
    const a3 = await Effect.runPromise(
      store.readOrPopulate({
        key: keyA,
        decode: decodeSample,
        load: loadLabel("a"),
        bucket: r2.bucket,
        edgeCache: edge.cache,
      }),
    );

    expect(a3).toBe(a1);
    expect(edge.stats().matches).toBe(edgeMatchesBefore);

    const bAfterEviction = await Effect.runPromise(
      store.readOrPopulate({
        key: keyB,
        decode: decodeSample,
        load: loadLabel("b"),
        bucket: r2.bucket,
        edgeCache: edge.cache,
      }),
    );

    expect(bAfterEviction.label).toBe("b");
    expect(edge.stats().matches).toBe(edgeMatchesBefore + 1);

    // Interrupting request 1 mid-flight must not fail or hang concurrent request 2 on the same key.
    const keyD = { namespace: "yards", entity: "yard/d", version: "1" };
    const req1Started = Deferred.makeUnsafe<void>();
    const req1Hold = Deferred.makeUnsafe<void>();
    const req2Release = Deferred.makeUnsafe<void>();

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber1 = yield* Effect.forkChild(
          store.readOrPopulate({
            key: keyD,
            decode: decodeSample,
            load: Effect.gen(function* () {
              yield* Deferred.succeed(req1Started, undefined);
              yield* Deferred.await(req1Hold);
              const value = { label: "from-req-1", items: [1] };

              return { value, json: JSON.stringify(value) };
            }),
            bucket: r2.bucket,
            edgeCache: edge.cache,
          }),
        );

        const fiber2 = yield* Effect.forkChild(
          store.readOrPopulate({
            key: keyD,
            decode: decodeSample,
            load: Effect.gen(function* () {
              yield* Deferred.await(req2Release);
              const value = { label: "from-req-2", items: [2] };

              return { value, json: JSON.stringify(value) };
            }),
            bucket: r2.bucket,
            edgeCache: edge.cache,
          }),
        );

        yield* Deferred.await(req1Started);
        yield* Fiber.interrupt(fiber1);
        yield* Deferred.succeed(req2Release, undefined);

        return yield* Fiber.join(fiber2);
      }),
    );

    expect(result).toEqual({ label: "from-req-2", items: [2] });
  });

  it("serves cold-POP misses from R2 without hitting DB and backfills that POP's edge cache", async () => {
    const storePopA = PublishedSnapshotCache.createStore<typeof SamplePayload.Type>(2);
    const storePopB = PublishedSnapshotCache.createStore<typeof SamplePayload.Type>(2);
    const storePopBFresh = PublishedSnapshotCache.createStore<typeof SamplePayload.Type>(2);
    const popA = memoryEdgeCache();
    const popB = memoryEdgeCache();
    const r2 = memoryBucket();
    let loads = 0;

    const key = {
      namespace: "directory",
      entity: "states/texas",
      version: "1798350000000-2026-12-28",
    };

    const load = Effect.sync(() => {
      loads += 1;
      const value = { label: "texas", items: [42] };

      return { value, json: JSON.stringify(value) };
    });

    await Effect.runPromise(
      storePopA.readOrPopulate({
        key,
        decode: decodeSample,
        load,
        bucket: r2.bucket,
        edgeCache: popA.cache,
      }),
    );

    const fromPopB = await Effect.runPromise(
      storePopB.readOrPopulate({
        key,
        decode: decodeSample,
        load,
        bucket: r2.bucket,
        edgeCache: popB.cache,
      }),
    );

    expect(fromPopB).toEqual({ label: "texas", items: [42] });
    expect(loads).toBe(1);
    expect(r2.stats()).toEqual({ gets: 2, puts: 1 });
    expect(popB.stats()).toEqual({ matches: 1, puts: 1 });

    const repeatPopB = await Effect.runPromise(
      storePopBFresh.readOrPopulate({
        key,
        decode: decodeSample,
        load,
        bucket: r2.bucket,
        edgeCache: popB.cache,
      }),
    );

    expect(repeatPopB).toEqual({ label: "texas", items: [42] });
    expect(loads).toBe(1);
    expect(r2.stats()).toEqual({ gets: 2, puts: 1 });
    expect(popB.stats()).toEqual({ matches: 2, puts: 1 });
  });

  it("rolls cleanly to a new version key on publish without invalidation", async () => {
    const store = PublishedSnapshotCache.createStore<typeof SamplePayload.Type>(2);
    const edge = memoryEdgeCache();
    const r2 = memoryBucket();
    let versionLabel = "publish-1";

    const load = Effect.sync(() => {
      const value = { label: versionLabel, items: [1] };

      return { value, json: JSON.stringify(value) };
    });

    const first = await Effect.runPromise(
      store.readOrPopulate({
        key: { namespace: "yards", entity: "pyp/1247", version: "1000-1-abc" },
        decode: decodeSample,
        load,
        bucket: r2.bucket,
        edgeCache: edge.cache,
      }),
    );

    versionLabel = "publish-2";

    const second = await Effect.runPromise(
      store.readOrPopulate({
        key: { namespace: "yards", entity: "pyp/1247", version: "2000-2-abc" },
        decode: decodeSample,
        load,
        bucket: r2.bucket,
        edgeCache: edge.cache,
      }),
    );

    expect(first.label).toBe("publish-1");
    expect(second.label).toBe("publish-2");
    expect(r2.objects.size).toBe(2);
  });

  it("skips writes when shouldStore returns false", async () => {
    const store = PublishedSnapshotCache.createStore<typeof SamplePayload.Type>(2);
    const edge = memoryEdgeCache();
    const r2 = memoryBucket();
    const mismatch = { label: "mismatch", items: [1, 2] };

    const value = await Effect.runPromise(
      store.readOrPopulate({
        key: { namespace: "yards", entity: "pyp/1247", version: "1000-5-abc" },
        decode: decodeSample,
        load: Effect.succeed({ value: mismatch, json: JSON.stringify(mismatch) }),
        shouldStore: (loaded) => loaded.items.length === 5,
        bucket: r2.bucket,
        edgeCache: edge.cache,
      }),
    );

    expect(value.label).toBe("mismatch");
    expect(r2.objects.size).toBe(0);
    expect(edge.entries.size).toBe(0);
  });

  it("falls through corrupt edge/R2 bytes and failing backends without swallowing DB errors", async () => {
    const edge = memoryEdgeCache();
    const r2 = memoryBucket();
    const key = { namespace: "yards", entity: "pyp/1247", version: "3000-1-abc" };

    edge.entries.set(
      PublishedSnapshotCache.edgeRequest(key).url,
      new Response(new Uint8Array([1, 2, 3]), { status: 200 }),
    );
    r2.objects.set(PublishedSnapshotCache.key(key), { bytes: new Uint8Array([4, 5, 6]) });

    const fresh = { label: "fresh", items: [9] };

    const recovered = await Effect.runPromise(
      PublishedSnapshotCache.createStore<typeof SamplePayload.Type>(0).readOrPopulate({
        key,
        decode: decodeSample,
        load: Effect.succeed({ value: fresh, json: JSON.stringify(fresh) }),
        bucket: r2.bucket,
        edgeCache: edge.cache,
      }),
    );

    expect(recovered).toEqual(fresh);

    const brokenEdge: EdgeCache = {
      async match() {
        throw new Error("edge read failed");
      },
      async put() {
        throw new Error("edge write failed");
      },
    };

    const brokenBucket: SnapshotBucket = {
      get: () => Effect.fail(new Error("r2 read failed")),
      put: () => Effect.fail(new Error("r2 write failed")),
    };

    const dbOk = { label: "db-ok", items: [7] };

    const failOpen = await Effect.runPromise(
      PublishedSnapshotCache.createStore<typeof SamplePayload.Type>(0).readOrPopulate({
        key,
        decode: decodeSample,
        load: Effect.succeed({ value: dbOk, json: JSON.stringify(dbOk) }),
        bucket: brokenBucket,
        edgeCache: brokenEdge,
      }),
    );

    expect(failOpen).toEqual(dbOk);

    const dbFailure = await Effect.runPromise(
      PublishedSnapshotCache.createStore<typeof SamplePayload.Type>(0)
        .readOrPopulate({
          key,
          decode: decodeSample,
          load: Effect.fail("db-down"),
          bucket: brokenBucket,
          edgeCache: brokenEdge,
        })
        .pipe(Effect.flip),
    );

    expect(dbFailure).toBe("db-down");
  });

  it("configures DashboardAssets to expire page-cache/v1/ after 7 days while preserving site assets", () => {
    expect(DASHBOARD_ASSETS_LIFECYCLE_RULES).toEqual([
      {
        id: "expire-page-cache",
        prefix: PAGE_CACHE_PREFIX,
        deleteObjectsTransition: {
          condition: { type: "Age", maxAge: 604_800 },
        },
      },
    ]);
    expect("v1/_astro/app.12345678.js".startsWith(PAGE_CACHE_PREFIX)).toBe(false);
    expect("v1/assets/app-12345678.css".startsWith(PAGE_CACHE_PREFIX)).toBe(false);
  });

  it("supports reusable document edge caches for state directory pages", async () => {
    const edge = memoryEdgeCache();

    const directoryCache = createDocumentEdgeCache({
      freshOrigin: "https://directory-document-cache.internal/v1",
      lastGoodOrigin: "https://directory-document-cache.internal/last-good/v1",
      freshTtlSeconds: 300,
      lastGoodTtlSeconds: 3 * 86_400,
      contentType: "text/html; charset=utf-8",
    });

    await Effect.runPromise(
      directoryCache.write("/junkyards/texas", "<main>Texas</main>", edge.cache),
    );

    expect(await Effect.runPromise(directoryCache.read("/junkyards/texas", edge.cache))).toBe(
      "<main>Texas</main>",
    );
    expect(
      await Effect.runPromise(directoryCache.readLastGood("/junkyards/texas", edge.cache)),
    ).toBe("<main>Texas</main>");
  });
});
