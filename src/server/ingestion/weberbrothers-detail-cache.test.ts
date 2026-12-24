import { afterEach, expect, spyOn, test } from "bun:test";
import { Effect } from "effect";
import type { ProviderRequestGate } from "~/server/ingestion/provider-http-client";
import { ProviderNotReadyDeferred } from "./provider-chunk-clock";
import { streamWeberbrothersInventoryWithRequestGate as stream } from "./weberbrothers-connector";
import {
  loadCachedWeberbrothersDetails,
  matchCachedWeberbrothersRecord,
  type WeberbrothersDetailCache,
} from "./weberbrothers-detail-cache";
import { WeberbrothersCursor } from "./weberbrothers-cursor";
import {
  parseWeberbrothersDetail,
  type WeberbrothersPost,
  type WeberbrothersRecord,
} from "./weberbrothers-parser";
import {
  weberbrothersFixtureDetail as detail,
  weberbrothersFixtureListing as listing,
  weberbrothersFixturePost as basePost,
  weberbrothersFixtureRoot as root,
} from "./weberbrothers-test-fixtures";

const gate: ProviderRequestGate = (request) => request;
const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

function mockSource(bodies: string[]) {
  const urls: string[] = [];
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL) => {
        urls.push(String(input));
        const body = bodies.shift();
        if (body === undefined)
          throw new Error("Unexpected test request: " + String(input));
        return new Response(body, {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      },
      { preconnect: originalFetch.preconnect },
    ),
  );
  return urls;
}

function makePosts(count: number): WeberbrothersPost[] {
  return Array.from({ length: count }, (_, index) => ({
    ...basePost,
    url: basePost.url.replace("/product/", `/product/cache-${index}-`),
    nativePostId: String(1920000 + index),
    stock: `WC${index}`,
    title: `2024 NISSAN MURANO SL ${index}`,
  }));
}

function makeMemoryCache(initial: Record<string, unknown> = {}) {
  const store = new Map<string, unknown>(Object.entries(initial));
  const reads: string[][] = [];
  const writes: string[][] = [];
  const cache: WeberbrothersDetailCache = {
    read: (postIds) =>
      Effect.sync(() => {
        reads.push([...postIds]);
        return postIds.map((id) => store.get(id) ?? null);
      }),
    write: (records) =>
      Effect.sync(() => {
        writes.push(Object.keys(records));
        for (const [id, record] of Object.entries(records)) {
          store.set(id, record);
        }
      }),
  };
  return { store, reads, writes, cache };
}

const limits = { minimumUniqueInventory: 1, previousUniqueInventory: null };

test("cold detail cache persists fetched detail records and warm run skips detail HTTP GETs", async () => {
  const posts = makePosts(3);
  const details = posts.map((post, index) =>
    detail(post, { vin: `5N1AZ3BS4SC11130${index}` }),
  );
  const { store, writes, cache } = makeMemoryCache();

  // First run (cold cache): opening + 3 detail GETs + closing = 5 HTTP requests.
  const firstUrls = mockSource([listing(posts), ...details, listing(posts)]);
  const firstVins: string[] = [];
  const first = await Effect.runPromise(
    stream(
      {
        ...limits,
        maxPages: 10,
        detailCache: cache,
        onBatch: (vehicles) =>
          Effect.sync(() => {
            firstVins.push(...vehicles.map((v) => v.vin));
          }),
      },
      gate,
    ),
  );
  expect(first.status).toBe("complete");
  expect(first.count).toBe(3);
  expect(firstUrls).toEqual([root, ...posts.map((p) => p.url), root]);
  expect(writes).toEqual(posts.map((p) => [p.nativePostId]));
  expect(store.size).toBe(3);

  // Second run (warm cache): opening + 0 detail GETs + closing = 2 HTTP requests.
  const secondUrls = mockSource([listing(posts), listing(posts)]);
  const secondVins: string[] = [];
  const second = await Effect.runPromise(
    stream(
      {
        ...limits,
        maxPages: 2,
        detailCache: cache,
        onBatch: (vehicles) =>
          Effect.sync(() => {
            secondVins.push(...vehicles.map((v) => v.vin));
          }),
      },
      gate,
    ),
  );
  expect(second.status).toBe("complete");
  expect(second.count).toBe(3);
  expect(second.pagesProcessed).toBe(2);
  expect(secondUrls).toEqual([root, root]);
  expect(secondVins).toEqual(firstVins);
});

test("changed listing title/stock or corrupt cache entry forces live re-fetch and updates cache", async () => {
  const posts = makePosts(3);
  const unchangedRecord = parseWeberbrothersDetail(
    detail(posts[0]!, { vin: "5N1AZ3BS4SC111400" }),
    posts[0]!,
  );
  const staleTitleRecord: WeberbrothersRecord = {
    ...parseWeberbrothersDetail(
      detail(posts[1]!, { vin: "5N1AZ3BS4SC111401" }),
      posts[1]!,
    ),
    post: { ...posts[1]!, title: "OLD TITLE" },
    heading: "OLD TITLE",
  };
  const { store, cache } = makeMemoryCache({
    [posts[0]!.nativePostId]: JSON.stringify(unchangedRecord),
    [posts[1]!.nativePostId]: staleTitleRecord,
    [posts[2]!.nativePostId]: "{corrupt json",
  });

  expect(
    matchCachedWeberbrothersRecord(staleTitleRecord, posts[1]!),
  ).toBeNull();
  expect(matchCachedWeberbrothersRecord("{corrupt json", posts[2]!)).toBeNull();

  const freshDetail1 = detail(posts[1]!, { vin: "5N1AZ3BS4SC111411" });
  const freshDetail2 = detail(posts[2]!, { vin: "5N1AZ3BS4SC111422" });
  const urls = mockSource([
    listing(posts),
    freshDetail1,
    freshDetail2,
    listing(posts),
  ]);
  const emitted: string[] = [];
  const result = await Effect.runPromise(
    stream(
      {
        ...limits,
        maxPages: 10,
        detailCache: cache,
        onBatch: (vehicles) =>
          Effect.sync(() => {
            emitted.push(...vehicles.map((v) => v.vin));
          }),
      },
      gate,
    ),
  );
  expect(result.status).toBe("complete");
  expect(urls).toEqual([root, posts[1]!.url, posts[2]!.url, root]);
  expect(emitted).toEqual([
    "5N1AZ3BS4SC111400",
    "5N1AZ3BS4SC111411",
    "5N1AZ3BS4SC111422",
  ]);
  expect(
    matchCachedWeberbrothersRecord(store.get(posts[1]!.nativePostId), posts[1]!)
      ?.fields.VIN,
  ).toBe("5N1AZ3BS4SC111411");
  expect(
    matchCachedWeberbrothersRecord(store.get(posts[2]!.nativePostId), posts[2]!)
      ?.fields.VIN,
  ).toBe("5N1AZ3BS4SC111422");
});

test("transient detailCache deferral preserves prior cache-advanced checkpoint", async () => {
  const posts = makePosts(2);
  const cachedFirst = parseWeberbrothersDetail(
    detail(posts[0]!, { vin: "5N1AZ3BS4SC111500" }),
    posts[0]!,
  );
  const openingUrls = mockSource([listing(posts)]);
  const opening = await Effect.runPromise(
    stream(
      {
        ...limits,
        maxPages: 1,
        onBatch: () => Effect.void,
      },
      gate,
    ),
  );
  expect(opening.cursor.phase).toBe("details");
  expect(openingUrls).toEqual([root]);

  // Second chunk: first post hits cache, second post misses and Redis write defers.
  const detailUrls = mockSource([
    detail(posts[1]!, { vin: "5N1AZ3BS4SC111501" }),
  ]);
  const cache: WeberbrothersDetailCache = {
    read: (ids) =>
      Effect.succeed(
        ids.map((id) => (id === posts[0]!.nativePostId ? cachedFirst : null)),
      ),
    write: () =>
      Effect.fail(
        new ProviderNotReadyDeferred({
          provider: "Weber Brothers",
          detail: "save persistent detail cache failed (503).",
        }),
      ),
  };
  const paused = await Effect.runPromise(
    stream(
      {
        ...limits,
        maxPages: 5,
        startCursor: WeberbrothersCursor.parse(
          WeberbrothersCursor.serialize(opening.cursor),
        ),
        detailCache: cache,
        onBatch: () => Effect.void,
      },
      gate,
    ),
  );
  expect(paused.status).toBe("paused");
  expect(paused.cursor.phase).toBe("details");
  expect(paused.cursor.records).toHaveLength(1);
  expect(paused.cursor.records[0]?.post.nativePostId).toBe(
    posts[0]!.nativePostId,
  );
  expect(detailUrls).toEqual([posts[1]!.url]);
});

test("loadCachedWeberbrothersDetails batches 200 posts per read and fails closed on length mismatch", async () => {
  const posts = makePosts(450);
  const { reads, cache } = makeMemoryCache();
  const loaded = await Effect.runPromise(
    loadCachedWeberbrothersDetails(posts, cache),
  );
  expect(Object.keys(loaded)).toHaveLength(0);
  expect(reads.map((batch) => batch.length).sort((a, b) => b - a)).toEqual([
    200, 200, 50,
  ]);

  const brokenCache: WeberbrothersDetailCache = {
    read: () => Effect.succeed([]),
    write: () => Effect.void,
  };
  await expect(
    Effect.runPromise(
      loadCachedWeberbrothersDetails(posts.slice(0, 2), brokenCache),
    ),
  ).rejects.toThrow("response length changed");
});
