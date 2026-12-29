import { PgliteClient } from "@effect/sql-pglite";
import { PublishedVehicle } from "@junkyard-index/inventory/published-vehicle";
import { IngestionSource } from "@junkyard-index/inventory/source";
import { VehicleKey } from "@junkyard-index/inventory/vehicle-key";
import { YardContext } from "@junkyard-index/inventory/yard-context";
import { YardDetailRoute } from "@junkyard-index/inventory/yard-detail-route";
import { YardListingRow } from "@junkyard-index/inventory/yard-listing";
import { YardPage } from "@junkyard-index/inventory/yard-page";
import { renderYardView } from "@junkyard-index/marketing/yard-view";
import { createYardPoints } from "@junkyard-index/search/yard-point";
import { expect, test } from "bun:test";
import { Effect, Fiber, Predicate, Schema } from "effect";
import { HttpServerResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import { readOpenBountyCandidatesOption } from "./bounties/yard-match.ts";
import {
  PublishedSnapshotCache,
  type EdgeCache,
  type SnapshotBucket,
} from "./infrastructure/published-snapshot-cache.ts";
import { createAuth } from "./migrations/auth.ts";
import { createBountyBoard } from "./migrations/bounty-board.ts";
import { createCrawlerPublication } from "./migrations/crawler-publication.ts";
import {
  addLegacyInventoryPaths,
  createDirectorySitemaps,
} from "./migrations/directory-sitemap.ts";
import { createInventory } from "./migrations/inventory.ts";
import { createNativeYardDirectory } from "./migrations/native-yard-directory.ts";
import { addPublicationClock } from "./migrations/publication-clock.ts";
import { createSearchVisibility } from "./migrations/search-visibility.ts";
import { createSearch } from "./migrations/search.ts";
import { createSourceCensus } from "./migrations/source-census.ts";
import { createYardPageContexts } from "./migrations/yard-page-context.ts";
import { createYardPathRedirect } from "./migrations/yard-path-redirect.ts";
import { readSearchVisibility } from "./search-visibility.ts";
import { readBodyTypes } from "./stand-ins.ts";
import { readYardPage, yardSnapshotVersion } from "./yard-response.ts";
import { YardReadCache } from "./yard/read-cache.ts";
import { StoredYardContext, YardTaxon } from "./yard/stored-context.ts";

const setupSchema = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`CREATE TABLE effect_sql_migrations (migration_id integer PRIMARY KEY)`;
  yield* sql`INSERT INTO effect_sql_migrations(migration_id) SELECT generate_series(1, 37)`;
  yield* createInventory;
  yield* createDirectorySitemaps;
  yield* addLegacyInventoryPaths;
  yield* createCrawlerPublication;
  yield* addPublicationClock;
  yield* createSearchVisibility;
  yield* createSourceCensus;
  yield* createYardPageContexts;
  yield* createNativeYardDirectory;
  yield* createYardPathRedirect;
});

function parseRoute(path: string) {
  const parsed = YardDetailRoute.parse(path);

  if (!parsed) throw new Error(`Expected valid yard route for ${path}`);

  return parsed;
}

function memoryEdgeCache() {
  const entries = new Map<string, Response>();

  const cache: EdgeCache = {
    async match(request) {
      const stored = entries.get(request.url);

      return stored ? stored.clone() : undefined;
    },
    async put(request, response) {
      entries.set(request.url, response.clone());
    },
  };

  return { cache, entries };
}

function memoryBucket() {
  const objects = new Map<string, Uint8Array>();
  let gets = 0;
  let puts = 0;

  const bucket: SnapshotBucket = {
    get: (key) =>
      Effect.sync(() => {
        gets += 1;
        const stored = objects.get(key);

        if (!stored) return null;

        return { bytes: () => Effect.succeed(stored) };
      }),
    put: (key, value) =>
      Effect.sync(() => {
        puts += 1;
        objects.set(key, new Uint8Array(value));
      }),
  };

  return { bucket, objects, stats: () => ({ gets, puts }) };
}

const YardResponseDocument = Schema.Struct({
  title: Schema.String,
  canonical: Schema.String,
  html: Schema.String,
});

const taxonomySeed = [
  {
    name: "Ford",
    slug: "ford",
    key: "FORD",
    models: [
      { name: "F-150", slug: "f-150" },
      { name: "Mustang", slug: "mustang" },
    ],
  },
  {
    name: "Honda",
    slug: "honda",
    key: "HONDA",
    models: [{ name: "Civic", slug: "civic" }],
  },
];

function makeSeededContext(count: number, publishedAt: number) {
  const [context] = YardContext.contexts(
    [
      {
        source: "pyp" as const,
        code: "1247",
        name: "Pick Your Part - Elkridge",
        city: "Elkridge",
        state: "MD",
        lat: 39.2,
        lng: -76.7,
        count,
        inventoryUrl: null,
        publishedAt,
        departedAt: null,
        metadata: null,
        check: { at: publishedAt, lastArrivalAt: publishedAt },
      },
    ],
    {
      capturedAt: publishedAt,
      publications: [{ source: "pyp", publishedAt }],
      ownerHidden: [],
    },
  );

  if (!context) throw new Error("Expected yard context");

  return context;
}

test("caches base yard once across make, model, and paginated routes, then rolls on next publish or departure", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const sql = yield* SqlClient.SqlClient;
      const t0 = 1_797_000_000_000;
      const t1 = t0 + 3_600_000;
      const sha = "a".repeat(64);
      const totalCars = 105;

      yield* sql`INSERT INTO inventory.search_visibility VALUES (true, ${t0}, '[]', ${JSON.stringify([{ source: "pyp", publishedAt: t0 }])})`;

      yield* sql`INSERT INTO inventory.yard_page_publication
        (singleton, context_sha256, facts_sha256, captured_at, pages, taxonomy)
        VALUES (true, ${sha}, ${sha}, ${t0}, 1, ${JSON.stringify(taxonomySeed)}::jsonb)`;

      yield* sql`INSERT INTO inventory.yard(source, code, name, city, state, lat, lng, updated_at)
        VALUES ('pyp', '1247', 'Pick Your Part - Elkridge', 'Elkridge', 'MD', 39.2, -76.7, ${t0})`;

      yield* sql`INSERT INTO inventory.crawl_publication(source, yard, day, started_at, digest, accepted, observed, committed_at)
        VALUES ('pyp', '1247', '2026-12-27', ${t0}, ${sha}, ${totalCars}, ${totalCars}, ${t0})`;

      for (let i = 0; i < totalCars; i += 1) {
        const make = i < 60 ? "Ford" : "Honda";
        const model = i < 40 ? "F-150" : i < 60 ? "Mustang" : "Civic";
        const vin = `1FTFW1ET${String(i).padStart(9, "0")}`;

        yield* sql`INSERT INTO inventory.vehicle(
            vin, source, location_code, location_name, location_city, state, state_abbr,
            year, make, model, lat, lng, first_seen_at, last_seen_at
          ) VALUES (
            ${vin}, 'pyp', '1247', 'Pick Your Part - Elkridge', 'Elkridge', 'Maryland', 'MD',
            ${2005 + (i % 15)}, ${make}, ${model}, 39.2, -76.7, ${t0 - i * 1_000}, ${t0}
          )`;
      }

      const context0 = makeSeededContext(totalCars, t0);

      yield* sql`INSERT INTO inventory.native_yard_directory (singleton, inputs, committed_at, taxonomy, catalog)
        VALUES (true, '[]'::jsonb, ${t0}, ${JSON.stringify(taxonomySeed)}::jsonb,
          '{"hubs":[],"makes":[],"chains":[],"legacyPypPaths":{}}'::jsonb)`;

      yield* sql`INSERT INTO inventory.native_yard_context (path, source, code, context)
        VALUES (${context0.yard.path.href}, 'pyp', '1247', ${JSON.stringify(context0)}::jsonb)`;

      const r2 = memoryBucket();
      const popA = memoryEdgeCache();
      const popB = memoryEdgeCache();
      const storeA = PublishedSnapshotCache.createStore<readonly (typeof YardListingRow.Type)[]>(2);
      const storeB = PublishedSnapshotCache.createStore<readonly (typeof YardListingRow.Type)[]>(2);
      const basePath = context0.yard.path.href;

      // 1. Cold miss on base yard populates 1 base-yard object in R2 + POP A edge cache + storeA.
      const baseRes = HttpServerResponse.toWeb(
        yield* readYardPage(basePath, parseRoute(basePath), "canonical", {
          snapshotBucket: r2.bucket,
          edgeCache: popA.cache,
          store: storeA,
        }),
      );

      expect(baseRes.status).toBe(200);

      const baseDoc = yield* Schema.decodeUnknownEffect(YardResponseDocument)(
        yield* Effect.promise(() => baseRes.json()),
      );

      expect(baseDoc.title).toContain("105 Vehicles");
      expect(r2.objects.size).toBe(1);
      expect(r2.stats()).toEqual({ gets: 1, puts: 1 });
      expect(popA.entries.size).toBe(1);

      // Delete live rows from Postgres to prove filtered/paginated hits do NOT query inventory.vehicle.
      yield* sql`DELETE FROM inventory.vehicle WHERE source = 'pyp' AND location_code = '1247'`;

      // 2. Make filter, model filter, and page 2 all run in-memory on the cached base yard.
      const makePath = `${basePath}/make/ford`;

      const makeRes = HttpServerResponse.toWeb(
        yield* readYardPage(makePath, parseRoute(makePath), "canonical", {
          snapshotBucket: r2.bucket,
          edgeCache: popA.cache,
          store: storeA,
        }),
      );

      expect(makeRes.status).toBe(200);

      const makeDoc = yield* Schema.decodeUnknownEffect(YardResponseDocument)(
        yield* Effect.promise(() => makeRes.json()),
      );

      expect(makeDoc.canonical).toBe(makePath);
      expect(makeDoc.title).toContain("Ford");
      expect(makeDoc.title).toContain("60 in Stock");

      const modelPath = `${basePath}/make/ford/model/f-150`;

      const modelRes = HttpServerResponse.toWeb(
        yield* readYardPage(modelPath, parseRoute(modelPath), "canonical", {
          snapshotBucket: r2.bucket,
          edgeCache: popA.cache,
          store: storeA,
        }),
      );

      expect(modelRes.status).toBe(200);

      const modelDoc = yield* Schema.decodeUnknownEffect(YardResponseDocument)(
        yield* Effect.promise(() => modelRes.json()),
      );

      expect(modelDoc.canonical).toBe(modelPath);
      expect(modelDoc.title).toContain("F-150");
      expect(modelDoc.title).toContain("40 in Stock");

      // 3. Cold POP B (fresh isolate store + empty edge cache) hits R2 for page 2 without touching inventory.vehicle.
      const page2Path = `${basePath}/page/2`;

      const page2Res = HttpServerResponse.toWeb(
        yield* readYardPage(page2Path, parseRoute(page2Path), "canonical", {
          snapshotBucket: r2.bucket,
          edgeCache: popB.cache,
          store: storeB,
        }),
      );

      expect(page2Res.status).toBe(200);

      const page2Doc = yield* Schema.decodeUnknownEffect(YardResponseDocument)(
        yield* Effect.promise(() => page2Res.json()),
      );

      expect(page2Doc.canonical).toBe(page2Path);
      expect(page2Doc.title).toContain("Page 2");
      expect(r2.stats()).toEqual({ gets: 2, puts: 1 });
      expect(popB.entries.size).toBe(1);

      // 4. Unknown make (404) skips R2 completely.
      const bogusPath = `${basePath}/make/not-a-make`;

      const bogusRes = HttpServerResponse.toWeb(
        yield* readYardPage(bogusPath, parseRoute(bogusPath), "canonical", {
          snapshotBucket: r2.bucket,
          edgeCache: popB.cache,
          store: storeB,
        }),
      );

      expect(bogusRes.status).toBe(404);
      expect(r2.stats()).toEqual({ gets: 2, puts: 1 });

      // 5. Simulate a new publish: version rolls automatically, re-reads DB, and serves the new car.
      yield* sql`INSERT INTO inventory.vehicle(
          vin, source, location_code, location_name, location_city, state, state_abbr,
          year, make, model, lat, lng, first_seen_at, last_seen_at
        ) VALUES (
          '1HGCM82633A004352', 'pyp', '1247', 'Pick Your Part - Elkridge', 'Elkridge', 'Maryland', 'MD',
          2020, 'Honda', 'Civic', 39.2, -76.7, ${t1}, ${t1}
        )`;

      yield* sql`INSERT INTO inventory.crawl_publication(source, yard, day, started_at, digest, accepted, observed, committed_at)
        VALUES ('pyp', '1247', '2026-12-28', ${t1}, ${"b".repeat(64)}, 1, 1, ${t1})`;

      yield* sql`UPDATE inventory.yard SET updated_at = ${t1} WHERE source = 'pyp' AND code = '1247'`;

      const context1 = makeSeededContext(1, t1);

      yield* sql`UPDATE inventory.native_yard_context SET context = ${JSON.stringify(context1)}::jsonb
        WHERE path = ${basePath}`;

      const refreshedRes = HttpServerResponse.toWeb(
        yield* readYardPage(basePath, parseRoute(basePath), "canonical", {
          snapshotBucket: r2.bucket,
          edgeCache: popA.cache,
          store: storeA,
        }),
      );

      expect(refreshedRes.status).toBe(200);

      const refreshedDoc = yield* Schema.decodeUnknownEffect(YardResponseDocument)(
        yield* Effect.promise(() => refreshedRes.json()),
      );

      expect(refreshedDoc.title).toContain("1 Vehicle");
      expect(refreshedDoc.html).toContain("2020 Honda Civic");
      expect(r2.objects.size).toBe(2);
      expect(r2.stats()).toEqual({ gets: 3, puts: 2 });

      // 6. Recording a manual departure rolls lastDepartedAt so a removed car cannot stay stale.
      const t2 = t1 + 60_000;

      yield* sql`INSERT INTO inventory.vehicle_departure(
          vin, source, location_code, year, make, model, available_date,
          first_seen_at, first_sighting, departed_at, recorded_at
        ) VALUES (
          '1HGCM82633A004352', 'pyp', '1247', 2020, 'Honda', 'Civic', NULL,
          ${t1}, 'arrival', ${t2}, ${t2}
        )`;

      yield* sql`DELETE FROM inventory.vehicle WHERE vin = '1HGCM82633A004352'`;

      const afterDeparture = HttpServerResponse.toWeb(
        yield* readYardPage(basePath, parseRoute(basePath), "canonical", {
          snapshotBucket: r2.bucket,
          edgeCache: popA.cache,
          store: storeA,
        }),
      );

      // Live DB has 0 rows while context still expects 1, so it retries meta once and returns 503 instead of stale cached data.
      expect(afterDeparture.status).toBe(503);
      expect(r2.stats()).toEqual({ gets: 5, puts: 2 });
    }).pipe(Effect.provide(PgliteClient.layer())),
  );
}, 30_000);

test("reloads loadYardMeta once and returns 200 when a publish lands between loadYardMeta and loadYardVehicles", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const sql = yield* SqlClient.SqlClient;
      const t0 = 1_797_100_000_000;
      const t1 = t0 + 60_000;
      const sha0 = "d".repeat(64);
      const sha1 = "e".repeat(64);

      yield* sql`INSERT INTO inventory.search_visibility VALUES (true, ${t0}, '[]', ${JSON.stringify([{ source: "pyp", publishedAt: t0 }])})`;

      yield* sql`INSERT INTO inventory.yard_page_publication
        (singleton, context_sha256, facts_sha256, captured_at, pages, taxonomy)
        VALUES (true, ${sha0}, ${sha0}, ${t0}, 1, ${JSON.stringify(taxonomySeed)}::jsonb)`;

      yield* sql`INSERT INTO inventory.yard(source, code, name, city, state, lat, lng, updated_at)
        VALUES ('pyp', '1247', 'Pick Your Part - Elkridge', 'Elkridge', 'MD', 39.2, -76.7, ${t0})`;

      yield* sql`INSERT INTO inventory.crawl_publication(source, yard, day, started_at, digest, accepted, observed, committed_at)
        VALUES ('pyp', '1247', '2026-12-27', ${t0}, ${sha0}, 1, 1, ${t0})`;

      yield* sql`INSERT INTO inventory.vehicle(
          vin, source, location_code, location_name, location_city, state, state_abbr,
          year, make, model, lat, lng, first_seen_at, last_seen_at
        ) VALUES (
          '1FTFW1ET000000001', 'pyp', '1247', 'Pick Your Part - Elkridge', 'Elkridge', 'Maryland', 'MD',
          2015, 'Ford', 'F-150', 39.2, -76.7, ${t0}, ${t0}
        )`;

      const context0 = makeSeededContext(1, t0);
      const basePath = context0.yard.path.href;

      yield* sql`INSERT INTO inventory.native_yard_directory (singleton, inputs, committed_at, taxonomy, catalog)
        VALUES (true, '[]'::jsonb, ${t0}, ${JSON.stringify(taxonomySeed)}::jsonb,
          '{"hubs":[],"makes":[],"chains":[],"legacyPypPaths":{}}'::jsonb)`;

      yield* sql`INSERT INTO inventory.native_yard_context (path, source, code, context)
        VALUES (${basePath}, 'pyp', '1247', ${JSON.stringify(context0)}::jsonb)`;

      const objects = new Map<string, Uint8Array>();
      const getKeys: string[] = [];
      let publishCommitted = false;

      // On the first R2 miss (right after loadYardMeta read count=1, before loadYardVehicles runs),
      // commit a new publish with count=2 so attempt 0 sees 2 rows vs meta.count=1.
      const racingBucket: SnapshotBucket = {
        get: (key) =>
          Effect.gen(function* () {
            getKeys.push(key);

            if (!publishCommitted) {
              publishCommitted = true;

              yield* sql`INSERT INTO inventory.vehicle(
                  vin, source, location_code, location_name, location_city, state, state_abbr,
                  year, make, model, lat, lng, first_seen_at, last_seen_at
                ) VALUES (
                  '1HGCM82633A004352', 'pyp', '1247', 'Pick Your Part - Elkridge', 'Elkridge', 'Maryland', 'MD',
                  2020, 'Honda', 'Civic', 39.2, -76.7, ${t1}, ${t1}
                )`;

              yield* sql`INSERT INTO inventory.crawl_publication(source, yard, day, started_at, digest, accepted, observed, committed_at)
                VALUES ('pyp', '1247', '2026-12-28', ${t1}, ${sha1}, 2, 2, ${t1})`;

              yield* sql`UPDATE inventory.yard SET updated_at = ${t1} WHERE source = 'pyp' AND code = '1247'`;

              const context1 = makeSeededContext(2, t1);

              yield* sql`UPDATE inventory.native_yard_context SET context = ${JSON.stringify(context1)}::jsonb
                WHERE path = ${basePath}`;
            }

            const stored = objects.get(key);

            return stored ? { bytes: () => Effect.succeed(stored) } : null;
          }),
        put: (key, value) =>
          Effect.sync(() => {
            objects.set(key, new Uint8Array(value));
          }),
      };

      const edge = memoryEdgeCache();
      const store = PublishedSnapshotCache.createStore<readonly (typeof YardListingRow.Type)[]>(2);

      const res = HttpServerResponse.toWeb(
        yield* readYardPage(basePath, parseRoute(basePath), "canonical", {
          snapshotBucket: racingBucket,
          edgeCache: edge.cache,
          store,
        }),
      );

      expect(res.status).toBe(200);

      const doc = yield* Schema.decodeUnknownEffect(YardResponseDocument)(
        yield* Effect.promise(() => res.json()),
      );

      expect(doc.title).toContain("2 Vehicles");
      expect(doc.html).toContain("2015 Ford F-150");
      expect(doc.html).toContain("2020 Honda Civic");
      // Attempt 0 looked up v0 (not cached because 2 !== 1); attempt 1 reloaded meta and cached v1 only.
      expect(getKeys.length).toBe(2);
      expect(getKeys[0]).not.toBe(getKeys[1]);
      expect(objects.size).toBe(1);
      expect(objects.has(getKeys[1] ?? "")).toBe(true);
    }).pipe(Effect.provide(PgliteClient.layer())),
  );
}, 30_000);

test("never caches an inconsistent mid-write 503 snapshot", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const sql = yield* SqlClient.SqlClient;
      const t0 = 1_797_000_000_000;
      const sha = "c".repeat(64);

      yield* sql`INSERT INTO inventory.search_visibility VALUES (true, ${t0}, '[]', ${JSON.stringify([{ source: "pyp", publishedAt: t0 }])})`;

      yield* sql`INSERT INTO inventory.yard_page_publication
        (singleton, context_sha256, facts_sha256, captured_at, pages, taxonomy)
        VALUES (true, ${sha}, ${sha}, ${t0}, 1, ${JSON.stringify(taxonomySeed)}::jsonb)`;

      yield* sql`INSERT INTO inventory.yard(source, code, name, city, state, lat, lng, updated_at)
        VALUES ('pyp', '1247', 'Pick Your Part - Elkridge', 'Elkridge', 'MD', 39.2, -76.7, ${t0})`;

      const context = makeSeededContext(5, t0);

      yield* sql`INSERT INTO inventory.native_yard_directory (singleton, inputs, committed_at, taxonomy, catalog)
        VALUES (true, '[]'::jsonb, ${t0}, ${JSON.stringify(taxonomySeed)}::jsonb,
          '{"hubs":[],"makes":[],"chains":[],"legacyPypPaths":{}}'::jsonb)`;

      yield* sql`INSERT INTO inventory.native_yard_context (path, source, code, context)
        VALUES (${context.yard.path.href}, 'pyp', '1247', ${JSON.stringify(context)}::jsonb)`;

      const r2 = memoryBucket();
      const edge = memoryEdgeCache();
      const store = PublishedSnapshotCache.createStore<readonly (typeof YardListingRow.Type)[]>(2);

      const res = HttpServerResponse.toWeb(
        yield* readYardPage(
          context.yard.path.href,
          parseRoute(context.yard.path.href),
          "canonical",
          {
            snapshotBucket: r2.bucket,
            edgeCache: edge.cache,
            store,
          },
        ),
      );

      expect(res.status).toBe(503);
      expect(r2.objects.size).toBe(0);
      expect(edge.entries.size).toBe(0);
    }).pipe(Effect.provide(PgliteClient.layer())),
  );
}, 30_000);

test("yardSnapshotVersion returns null without timestamps and rolls on publish, departure, or count changes", () => {
  expect(
    yardSnapshotVersion({
      lastPublishedAt: null,
      yardUpdatedAt: null,
      lastDepartedAt: null,
      publishedAt: null,
      checkedAt: null,
      count: 10,
    }),
  ).toBeNull();

  const base = {
    lastPublishedAt: 1_797_000_000_000,
    yardUpdatedAt: 1_797_000_000_000,
    lastDepartedAt: null,
    publishedAt: 1_797_000_000_000,
    checkedAt: 1_797_000_000_000,
    count: 100,
  };

  const v1 = yardSnapshotVersion(base);
  const v2 = yardSnapshotVersion({ ...base, lastPublishedAt: 1_797_000_060_000 });
  const v3 = yardSnapshotVersion({ ...base, count: 101 });
  const v4 = yardSnapshotVersion({ ...base, lastDepartedAt: 1_797_000_120_000 });

  expect(v1).not.toBeNull();
  expect(v1).not.toBe(v2);
  expect(v1).not.toBe(v3);
  expect(v1).not.toBe(v4);
});

test("handles a 12,605-car yard snapshot round-trip, make/model filtering, and SSR well under 1 MiB compressed", async () => {
  const count = 12_605;
  const now = 1_798_350_000_000;

  const context = await Effect.runPromise(
    Schema.decodeUnknownEffect(StoredYardContext)(makeSeededContext(count, now)),
  );

  const taxonomy = await Effect.runPromise(
    Schema.decodeUnknownEffect(Schema.Array(YardTaxon))(taxonomySeed),
  );

  const makes = ["Ford", "Honda"] as const;
  const rows: (typeof YardListingRow.Type)[] = [];

  for (let i = 0; i < count; i += 1) {
    const make = makes[i % 2] ?? "Ford";
    const model = make === "Ford" ? (i % 4 === 0 ? "F-150" : "Mustang") : "Civic";

    rows.push({
      vin: `1FTFW1ET${String(i).padStart(9, "0")}`,
      year: 2005 + (i % 18),
      make,
      model,
      source_model: model,
      color: "Silver",
      stock_number: `STK-${i}`,
      image_url: null,
      available_date: "2026-12-27",
      section: "A",
      row: String((i % 40) + 1),
      space: String((i % 20) + 1),
      details_url: null,
      engine: "3.5L V6",
      trim: "XLT",
      first_seen_at: now - i * 1_000,
      last_seen_at: now,
      missing_since_at: null,
      observed_arrival_at: now - i * 1_000,
    });
  }

  const store = PublishedSnapshotCache.createStore<readonly (typeof YardListingRow.Type)[]>(2);

  const r2 = memoryBucket();
  const edge = memoryEdgeCache();
  const key = { namespace: "yards", entity: "calton/elkridge", version: `${now}-${count}-bench` };

  const cached = await Effect.runPromise(
    store.readOrPopulate({
      key,
      decode: PublishedSnapshotCache.jsonDecoder(Schema.Array(YardListingRow)),
      load: Effect.succeed({ value: rows, json: JSON.stringify(rows) }),
      bucket: r2.bucket,
      edgeCache: edge.cache,
    }),
  );

  const gzBytes = r2.objects.get(PublishedSnapshotCache.key(key));

  expect(gzBytes).toBeDefined();
  expect(gzBytes?.byteLength ?? 0).toBeLessThan(1_048_576);
  expect(cached.length).toBe(count);

  const modelRoute = parseRoute(`${context.yard.path.href}/make/ford/model/f-150`);

  const doc = YardPage.document(
    context,
    modelRoute,
    taxonomy,
    cached,
    now,
    "https://junkyardindex.com",
  );

  expect(doc).not.toBeNull();
  expect(doc?.page.total).toBe(3152);

  if (doc) {
    const rendered = renderYardView(doc, [], new Map());
    expect(rendered.html.length).toBeGreaterThan(1000);
  }
}, 30_000);

test("cached ~nv1: yard snapshots round-trip through 19-tuple R2/edge/LRU cache with distinct public ids, blank vin, and zero ~nv1: in HTML", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const sql = yield* SqlClient.SqlClient;
      const t0 = 1_797_000_000_000;
      const sha = "c".repeat(64);
      const realVin = "1FTFW1EV0AKA23366";
      const keyPhoto = "~nv1:pyp:1247:000000026776:g1";
      const keyNoPhoto = "~nv1:pyp:1247:STK00007:g1";

      yield* sql`INSERT INTO inventory.vin_decode_cache(pattern, data, updated_at)
        VALUES ('v2:1FTFW1EVAK:2010', '{"bodyClass":"Pickup"}'::jsonb, ${t0})`;

      yield* sql`INSERT INTO inventory.search_visibility VALUES (true, ${t0}, '[]', ${JSON.stringify([{ source: "pyp", publishedAt: t0 }])})`;

      yield* sql`INSERT INTO inventory.yard_page_publication
        (singleton, context_sha256, facts_sha256, captured_at, pages, taxonomy)
        VALUES (true, ${sha}, ${sha}, ${t0}, 1, ${JSON.stringify(taxonomySeed)}::jsonb)`;

      yield* sql`INSERT INTO inventory.yard(source, code, name, city, state, lat, lng, updated_at)
        VALUES ('pyp', '1247', 'Pick Your Part - Elkridge', 'Elkridge', 'MD', 39.2, -76.7, ${t0})`;

      yield* sql`INSERT INTO inventory.crawl_publication(source, yard, day, started_at, digest, accepted, observed, committed_at)
        VALUES ('pyp', '1247', '2026-12-27', ${t0}, ${sha}, 3, 3, ${t0})`;

      yield* sql`INSERT INTO inventory.vehicle(
          vin, source, location_code, location_name, location_city, state, state_abbr,
          year, make, model, color, stock_number, image_url, lat, lng, first_seen_at, last_seen_at
        ) VALUES
          (${keyPhoto}, 'pyp', '1247', 'Pick Your Part - Elkridge', 'Elkridge', 'Maryland', 'MD',
           2012, 'Ford', 'F-150', 'Blue', '000000026776', 'https://cdn.example.test/donor.jpg', 39.2, -76.7, ${t0}, ${t0}),
          (${keyNoPhoto}, 'pyp', '1247', 'Pick Your Part - Elkridge', 'Elkridge', 'Maryland', 'MD',
           2011, 'Honda', 'Civic', 'Red', 'STK00007', NULL, 39.2, -76.7, ${t0}, ${t0}),
          (${realVin}, 'pyp', '1247', 'Pick Your Part - Elkridge', 'Elkridge', 'Maryland', 'MD',
           2010, 'Ford', 'F-150', 'Silver', 'REAL-1', NULL, 39.2, -76.7, ${t0}, ${t0})`;

      const context = makeSeededContext(3, t0);

      yield* sql`INSERT INTO inventory.native_yard_directory (singleton, inputs, committed_at, taxonomy, catalog)
        VALUES (true, '[]'::jsonb, ${t0}, ${JSON.stringify(taxonomySeed)}::jsonb,
          '{"hubs":[],"makes":[],"chains":[],"legacyPypPaths":{}}'::jsonb)`;

      yield* sql`INSERT INTO inventory.native_yard_context (path, source, code, context)
        VALUES (${context.yard.path.href}, 'pyp', '1247', ${JSON.stringify(context)}::jsonb)`;

      const r2 = memoryBucket();
      const edge = memoryEdgeCache();
      const emptyEdge = memoryEdgeCache();
      const storeA = PublishedSnapshotCache.createStore<readonly (typeof YardListingRow.Type)[]>(2);
      const storeB = PublishedSnapshotCache.createStore<readonly (typeof YardListingRow.Type)[]>(2);
      const storeC = PublishedSnapshotCache.createStore<readonly (typeof YardListingRow.Type)[]>(2);
      const route = parseRoute(context.yard.path.href);

      const readDoc = (store: typeof storeA, edgeCache: EdgeCache) =>
        readYardPage(context.yard.path.href, route, "canonical", {
          snapshotBucket: r2.bucket,
          edgeCache,
          store,
        }).pipe(
          Effect.flatMap((response) =>
            Effect.promise(async () => {
              const text = await HttpServerResponse.toWeb(response).text();

              return {
                text,
                doc: Schema.decodeUnknownSync(YardResponseDocument)(JSON.parse(text)),
              };
            }),
          ),
        );

      // 1. Cold DB read populates R2 + edge + storeA LRU.
      const cold = yield* readDoc(storeA, edge.cache);
      expect(r2.stats().puts).toBe(1);

      // 2. Cold isolate storeB reads from edge cache (decodes 19-column tuples).
      const fromEdge = yield* readDoc(storeB, edge.cache);

      // 3. Cold isolate storeC with empty edge cache reads gzipped 19-column tuples from R2.
      const fromR2 = yield* readDoc(storeC, emptyEdge.cache);
      expect(r2.stats().gets).toBeGreaterThanOrEqual(2);

      for (const result of [cold, fromEdge, fromR2]) {
        expect(result.doc.html).toBe(cold.doc.html);
        expect(result.text).not.toContain("~nv1:");
        expect(result.doc.html).toContain(realVin);
        expect(result.doc.html).toContain("000000026776");
        expect(result.doc.html).toContain("STK00007");
        expect(result.doc.html).toContain(`data-car="${VehicleKey.publicId(keyPhoto)}"`);
        expect(result.doc.html.match(/data-yard-vehicle-row/gu)).toHaveLength(3);
      }
    }).pipe(Effect.provide(PgliteClient.layer())),
  );
}, 30_000);

interface RecordedQuery {
  readonly sql: string;
  readonly rowCount: number;
  readonly bytes: number;
}

function recordPgliteQueries(pg: PgliteClient.PgliteClient) {
  const originalQuery = pg.pglite.query;
  const queries: RecordedQuery[] = [];

  pg.pglite.query = new Proxy(originalQuery, {
    apply: async (target, thisArg, argArray) => {
      const query = Predicate.isString(argArray[0]) ? argArray[0] : "";
      const result = await target.call(thisArg, query, argArray[1], argArray[2]);

      queries.push({
        sql: query,
        rowCount: result.rows.length,
        bytes: Buffer.byteLength(JSON.stringify(result.rows), "utf8"),
      });

      return result;
    },
  });

  return {
    queries,
    totalBytes: () => queries.reduce((sum, entry) => sum + entry.bytes, 0),
    clear: () => {
      queries.length = 0;
    },
    restore: () => {
      pg.pglite.query = originalQuery;
    },
  };
}

function makeLargeTaxonomy() {
  const makes: (typeof YardTaxon.Type)[] = [...taxonomySeed];

  for (let makeIndex = 0; makeIndex < 84; makeIndex += 1) {
    const models: { readonly name: string; readonly slug: string }[] = [];

    for (let modelIndex = 0; modelIndex < 46; modelIndex += 1) {
      models.push({
        name: `Model Series ${makeIndex}-${modelIndex}`,
        slug: `model-series-${makeIndex}-${modelIndex}`,
      });
    }

    makes.push({
      name: `Catalog Make ${makeIndex}`,
      slug: `catalog-make-${makeIndex}`,
      key: `CATALOG MAKE ${makeIndex}`,
      models,
    });
  }

  return makes;
}

test("warm isolate hit skips taxonomy, visibility, bounties, and bodyTypes queries and cuts Postgres egress by >98%", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      yield* createAuth;
      yield* createBountyBoard;
      yield* createSearch;
      yield* createYardPoints;

      const sql = yield* SqlClient.SqlClient;
      const pg = yield* PgliteClient.PgliteClient;
      const t0 = Date.now() - 60_000;
      const sha = "f".repeat(64);
      const totalCars = 60;
      const largeTaxonomy = makeLargeTaxonomy();
      const taxonomyBytes = Buffer.byteLength(JSON.stringify(largeTaxonomy), "utf8");

      expect(taxonomyBytes).toBeGreaterThanOrEqual(175_000);

      yield* sql`INSERT INTO inventory.search_visibility VALUES (true, ${t0}, '[]', ${JSON.stringify([{ source: "pyp", publishedAt: t0 }])})`;

      yield* sql`INSERT INTO inventory.yard_page_publication
        (singleton, context_sha256, facts_sha256, captured_at, pages, taxonomy)
        VALUES (true, ${sha}, ${sha}, ${t0}, 1, ${JSON.stringify(largeTaxonomy)}::jsonb)`;

      yield* sql`INSERT INTO inventory.yard(source, code, name, city, state, lat, lng, updated_at)
        VALUES ('pyp', '1247', 'Pick Your Part - Elkridge', 'Elkridge', 'MD', 39.2, -76.7, ${t0})`;

      yield* sql`INSERT INTO search.yard_point(source, location_code, service, lat, lng, vehicles)
        VALUES ('pyp', '1247', 'self_service', 39.2, -76.7, ${totalCars})`;

      yield* sql`INSERT INTO inventory.crawl_publication(source, yard, day, started_at, digest, accepted, observed, committed_at)
        VALUES ('pyp', '1247', '2026-12-28', ${t0}, ${sha}, ${totalCars}, ${totalCars}, ${t0})`;

      yield* sql`INSERT INTO auth."user"(id, name, email, email_verified, created_at, updated_at)
        VALUES ('buyer-1', 'Buyer', 'buyer@example.invalid', true, now(), now())`;

      for (let b = 0; b < 10; b += 1) {
        yield* sql`INSERT INTO bounties.bounty(
          id, buyer_user_id, buyer_display_name, status, part_name, year_min, year_max, make, model,
          destination_zip, destination_city, destination_state, destination_lat, destination_lng,
          delivery_preference, bounty_cents, shipping_cents, platform_fee_bps, platform_fee_cents
        ) VALUES (
          ${`a527b213-5fd6-4e98-85c5-ccc5e72081c${b}`}, 'buyer-1', 'Buyer', 'open', ${`Tailgate assembly ${b}`},
          2005, 2020, 'Ford', 'F-150', '21075', 'Elkridge', 'MD', 39.2, -76.7,
          'ship_to_me', 10000, 2500, 1500, 1500
        )`;
      }

      const pageCars: {
        readonly vin: string;
        readonly year: number;
        readonly make: string;
        readonly model: string;
      }[] = [];

      const vinChars = "ABCDEFGHJKLMNPRSTUVWXYZ0123456789";

      for (let i = 0; i < totalCars; i += 1) {
        const make = i < 40 ? "Ford" : "Honda";
        const model = i < 25 ? "F-150" : i < 40 ? "Mustang" : "Civic";
        const year = 2010;
        const c1 = vinChars[i % vinChars.length] ?? "A";
        const c2 = vinChars[Math.floor(i / vinChars.length) % vinChars.length] ?? "B";
        const vin = `1FTFW1${c1}${c2}0AKA${String(i).padStart(5, "0")}`;
        const pattern = PublishedVehicle.pattern(vin, year);

        if (pattern === null) throw new Error(`Expected valid VIN pattern for ${vin}`);

        if (i < 30) pageCars.push({ vin, year, make, model });

        yield* sql`INSERT INTO inventory.vin_decode_cache(pattern, data, updated_at)
          VALUES (${pattern},
            ${JSON.stringify({ bodyClass: make === "Ford" ? "Pickup" : "Sedan/Saloon" })}::jsonb, ${t0})
          ON CONFLICT (pattern) DO NOTHING`;

        yield* sql`INSERT INTO inventory.vehicle(
            vin, source, location_code, location_name, location_city, state, state_abbr,
            year, make, model, lat, lng, first_seen_at, last_seen_at
          ) VALUES (
            ${vin}, 'pyp', '1247', 'Pick Your Part - Elkridge', 'Elkridge', 'Maryland', 'MD',
            ${year}, ${make}, ${model}, 39.2, -76.7, ${t0 - i * 1_000}, ${t0}
          )`;
      }

      const context0 = makeSeededContext(totalCars, t0);
      const basePath = context0.yard.path.href;

      yield* sql`INSERT INTO inventory.native_yard_directory (singleton, inputs, committed_at, taxonomy, catalog)
        VALUES (true, '[]'::jsonb, ${t0}, ${JSON.stringify(largeTaxonomy)}::jsonb,
          '{"hubs":[],"makes":[],"chains":[],"legacyPypPaths":{}}'::jsonb)`;

      yield* sql`INSERT INTO inventory.native_yard_context (path, source, code, context)
        VALUES (${basePath}, 'pyp', '1247', ${JSON.stringify(context0)}::jsonb)`;

      const recorder = recordPgliteQueries(pg);

      try {
        // Measure legacy warm-hit baseline: loadYardMeta (selecting p.taxonomy) + visibility + bounties + bodyTypes.
        recorder.clear();

        yield* sql`SELECT p.taxonomy, c.context, NULL::jsonb AS publication,
          (SELECT max(cp.committed_at)::float8 FROM inventory.crawl_publication cp
            WHERE cp.source=c.source AND cp.yard=c.code AND cp.committed_at IS NOT NULL) AS "lastPublishedAt",
          (SELECT NULLIF(y.updated_at, 0)::float8 FROM inventory.yard y
            WHERE y.source=c.source AND y.code=c.code) AS "yardUpdatedAt",
          (SELECT max(d.departed_at)::float8 FROM inventory.vehicle_departure d
            WHERE d.source=c.source AND d.location_code=c.code) AS "lastDepartedAt",
          NULL::text AS "rowsJson"
          FROM inventory.current_yard_taxonomy p LEFT JOIN inventory.current_yard_context c ON c.path=${basePath}`;
        yield* readSearchVisibility(Date.now());
        yield* readOpenBountyCandidatesOption;
        yield* readBodyTypes(pageCars);

        const beforeQueries = recorder.queries.length;
        const beforeBytes = recorder.totalBytes();

        expect(beforeQueries).toBe(4);
        expect(beforeBytes).toBeGreaterThan(180_000);

        const r2 = memoryBucket();
        const edge = memoryEdgeCache();

        const store =
          PublishedSnapshotCache.createStore<readonly (typeof YardListingRow.Type)[]>(2);

        const readCache = YardReadCache.create();

        // 1. Cold miss on fresh isolate fetches taxonomy + vehicles + visibility + bounties + bodyTypes once.
        recorder.clear();

        const coldRes = HttpServerResponse.toWeb(
          yield* readYardPage(basePath, parseRoute(basePath), "canonical", {
            snapshotBucket: r2.bucket,
            edgeCache: edge.cache,
            store,
            readCache,
          }),
        );

        expect(coldRes.status).toBe(200);
        expect(
          recorder.queries.some((entry) => entry.sql.includes("coalesce(n.taxonomy, p.taxonomy)")),
        ).toBe(true);
        const coldBytes = recorder.totalBytes();
        expect(coldBytes).toBeGreaterThan(180_000);

        // 2. Warm isolate hit on filtered route executes ONLY 1 tiny loadYardMeta query (no taxonomy, visibility, bounties, bodyTypes, or vehicles).
        recorder.clear();

        const makePath = `${basePath}/make/ford`;

        const warmRes = HttpServerResponse.toWeb(
          yield* readYardPage(makePath, parseRoute(makePath), "canonical", {
            snapshotBucket: r2.bucket,
            edgeCache: edge.cache,
            store,
            readCache,
          }),
        );

        expect(warmRes.status).toBe(200);

        const warmDoc = yield* Schema.decodeUnknownEffect(YardResponseDocument)(
          yield* Effect.promise(() => warmRes.json()),
        );

        expect(warmDoc.title).toContain("Ford");
        expect(warmDoc.title).toContain("40 in Stock");

        const afterQueries = recorder.queries.length;
        const afterBytes = recorder.totalBytes();

        expect(afterQueries).toBe(1);
        expect(recorder.queries[0]?.sql).toContain('AS "taxonomyVersion"');
        expect(recorder.queries[0]?.sql).not.toContain("p.taxonomy");
        expect(recorder.queries[0]?.sql).not.toContain("n.taxonomy");
        expect(recorder.queries.some((entry) => entry.sql.includes("search_visibility"))).toBe(
          false,
        );
        expect(recorder.queries.some((entry) => entry.sql.includes("bounties.bounty"))).toBe(false);
        expect(recorder.queries.some((entry) => entry.sql.includes("vin_decode_cache"))).toBe(
          false,
        );
        expect(recorder.queries.some((entry) => entry.sql.includes("inventory.vehicle "))).toBe(
          false,
        );
        expect(afterBytes).toBeLessThan(4_000);
        expect(afterBytes / beforeBytes).toBeLessThan(0.02);
      } finally {
        recorder.restore();
      }
    }).pipe(Effect.provide(PgliteClient.layer())),
  );
}, 30_000);

test("taxonomy version change immediately invalidates isolate cache on publish, in-place update, and fallback", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const sql = yield* SqlClient.SqlClient;
      const pg = yield* PgliteClient.PgliteClient;
      const t0 = Date.now() - 60_000;
      const t1 = t0 + 10_000;
      const sha = "a".repeat(64);

      yield* sql`INSERT INTO inventory.search_visibility VALUES (true, ${t0}, '[]', ${JSON.stringify([{ source: "pyp", publishedAt: t0 }])})`;

      yield* sql`INSERT INTO inventory.yard_page_publication
        (singleton, context_sha256, facts_sha256, captured_at, pages, taxonomy)
        VALUES (true, ${sha}, ${sha}, ${t0}, 1, ${JSON.stringify([
          ...taxonomySeed,
          { name: "Mazda", slug: "mazda", key: "MAZDA", models: [{ name: "3", slug: "3" }] },
        ])}::jsonb)`;

      yield* sql`INSERT INTO inventory.yard(source, code, name, city, state, lat, lng, updated_at)
        VALUES ('pyp', '1247', 'Pick Your Part - Elkridge', 'Elkridge', 'MD', 39.2, -76.7, ${t0})`;

      yield* sql`INSERT INTO inventory.crawl_publication(source, yard, day, started_at, digest, accepted, observed, committed_at)
        VALUES ('pyp', '1247', '2026-12-28', ${t0}, ${sha}, 3, 3, ${t0})`;

      yield* sql`INSERT INTO inventory.vehicle(
          vin, source, location_code, location_name, location_city, state, state_abbr,
          year, make, model, lat, lng, first_seen_at, last_seen_at
        ) VALUES
          ('1FTFW1ET000000001', 'pyp', '1247', 'Pick Your Part - Elkridge', 'Elkridge', 'Maryland', 'MD',
           2015, 'Toyota', 'Camry', 39.2, -76.7, ${t0}, ${t0}),
          ('1FTFW1ET000000002', 'pyp', '1247', 'Pick Your Part - Elkridge', 'Elkridge', 'Maryland', 'MD',
           2016, 'Subaru', 'Outback', 39.2, -76.7, ${t0}, ${t0}),
          ('1FTFW1ET000000003', 'pyp', '1247', 'Pick Your Part - Elkridge', 'Elkridge', 'Maryland', 'MD',
           2017, 'Mazda', '3', 39.2, -76.7, ${t0}, ${t0})`;

      const context0 = makeSeededContext(3, t0);
      const basePath = context0.yard.path.href;

      yield* sql`INSERT INTO inventory.native_yard_directory (singleton, inputs, committed_at, taxonomy, catalog)
        VALUES (true, '[]'::jsonb, ${t0}, ${JSON.stringify(taxonomySeed)}::jsonb,
          '{"hubs":[],"makes":[],"chains":[],"legacyPypPaths":{}}'::jsonb)`;

      yield* sql`INSERT INTO inventory.native_yard_context (path, source, code, context)
        VALUES (${basePath}, 'pyp', '1247', ${JSON.stringify(context0)}::jsonb)`;

      yield* sql`INSERT INTO inventory.yard_page_context (path, source, code, context)
        VALUES (${basePath}, 'pyp', '1247', ${JSON.stringify(context0)}::jsonb)`;

      const r2 = memoryBucket();
      const edge = memoryEdgeCache();
      const store = PublishedSnapshotCache.createStore<readonly (typeof YardListingRow.Type)[]>(2);
      const readCache = YardReadCache.create();
      const recorder = recordPgliteQueries(pg);

      const countTaxonomyQueries = () =>
        recorder.queries.filter((entry) => entry.sql.includes("coalesce(n.taxonomy, p.taxonomy)"))
          .length;

      try {
        // Warm cache on taxonomy v1 (Ford + Honda only).
        const warmBase = HttpServerResponse.toWeb(
          yield* readYardPage(basePath, parseRoute(basePath), "canonical", {
            snapshotBucket: r2.bucket,
            edgeCache: edge.cache,
            store,
            readCache,
          }),
        );

        expect(warmBase.status).toBe(200);
        expect(countTaxonomyQueries()).toBe(1);

        // Toyota is not in v1 -> 404 with 0 taxonomy queries.
        recorder.clear();

        const beforePublish = HttpServerResponse.toWeb(
          yield* readYardPage(
            `${basePath}/make/toyota`,
            parseRoute(`${basePath}/make/toyota`),
            "canonical",
            {
              snapshotBucket: r2.bucket,
              edgeCache: edge.cache,
              store,
              readCache,
            },
          ),
        );

        expect(beforePublish.status).toBe(404);
        expect(countTaxonomyQueries()).toBe(0);

        // 1. Directory publish advances committed_at and adds Toyota -> immediate invalidation.
        const taxonomyV2 = [
          ...taxonomySeed,
          {
            name: "Toyota",
            slug: "toyota",
            key: "TOYOTA",
            models: [{ name: "Camry", slug: "camry" }],
          },
        ];

        yield* sql`UPDATE inventory.native_yard_directory
          SET committed_at = ${t1}, taxonomy = ${JSON.stringify(taxonomyV2)}::jsonb
          WHERE singleton`;

        recorder.clear();

        const afterPublish = HttpServerResponse.toWeb(
          yield* readYardPage(
            `${basePath}/make/toyota`,
            parseRoute(`${basePath}/make/toyota`),
            "canonical",
            {
              snapshotBucket: r2.bucket,
              edgeCache: edge.cache,
              store,
              readCache,
            },
          ),
        );

        expect(afterPublish.status).toBe(200);
        expect(countTaxonomyQueries()).toBe(1);

        // Subsequent request hits v2 in isolate cache with 0 taxonomy queries.
        recorder.clear();

        const afterPublishWarm = HttpServerResponse.toWeb(
          yield* readYardPage(
            `${basePath}/make/toyota/model/camry`,
            parseRoute(`${basePath}/make/toyota/model/camry`),
            "canonical",
            { snapshotBucket: r2.bucket, edgeCache: edge.cache, store, readCache },
          ),
        );

        expect(afterPublishWarm.status).toBe(200);
        expect(countTaxonomyQueries()).toBe(0);

        // 2. In-place UPDATE without changing committed_at STILL invalidates immediately via xmin/ctid.
        const taxonomyV3 = [
          ...taxonomyV2,
          {
            name: "Subaru",
            slug: "subaru",
            key: "SUBARU",
            models: [{ name: "Outback", slug: "outback" }],
          },
        ];

        yield* sql`UPDATE inventory.native_yard_directory
          SET taxonomy = ${JSON.stringify(taxonomyV3)}::jsonb
          WHERE singleton`;

        recorder.clear();

        const afterInPlaceUpdate = HttpServerResponse.toWeb(
          yield* readYardPage(
            `${basePath}/make/subaru`,
            parseRoute(`${basePath}/make/subaru`),
            "canonical",
            {
              snapshotBucket: r2.bucket,
              edgeCache: edge.cache,
              store,
              readCache,
            },
          ),
        );

        expect(afterInPlaceUpdate.status).toBe(200);
        expect(countTaxonomyQueries()).toBe(1);

        // 3. Removing native_yard_directory falls back to yard_page_publication taxonomy (which has Mazda).
        yield* sql`DELETE FROM inventory.native_yard_context`;
        yield* sql`DELETE FROM inventory.native_yard_directory`;

        recorder.clear();

        const afterFallback = HttpServerResponse.toWeb(
          yield* readYardPage(
            `${basePath}/make/mazda`,
            parseRoute(`${basePath}/make/mazda`),
            "canonical",
            {
              snapshotBucket: r2.bucket,
              edgeCache: edge.cache,
              store,
              readCache,
            },
          ),
        );

        expect(afterFallback.status).toBe(200);
        expect(countTaxonomyQueries()).toBe(1);
      } finally {
        recorder.restore();
      }
    }).pipe(Effect.provide(PgliteClient.layer())),
  );
}, 30_000);

test("cached hidden visibility immediately bypasses and refreshes when a yard publishes within the TTL", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      yield* createSearch;
      yield* createYardPoints;

      const sql = yield* SqlClient.SqlClient;
      const pg = yield* PgliteClient.PgliteClient;
      const now = Date.now();
      const staleAt = now - 20 * 86_400_000;
      const sha0 = "1".repeat(64);
      const sha1 = "2".repeat(64);

      const baselinePublications = IngestionSource.literals.map((source) => ({
        source,
        publishedAt: now - 1_000,
      }));

      yield* sql`INSERT INTO inventory.search_visibility VALUES (true, ${now - 1_000}, '[]', ${JSON.stringify(baselinePublications)}::jsonb)`;

      yield* sql`INSERT INTO inventory.yard_page_publication
        (singleton, context_sha256, facts_sha256, captured_at, pages, taxonomy)
        VALUES (true, ${sha0}, ${sha0}, ${staleAt}, 1, ${JSON.stringify(taxonomySeed)}::jsonb)`;

      yield* sql`INSERT INTO inventory.yard(source, code, name, city, state, lat, lng, updated_at) VALUES
        ('pyp', '1247', 'Pick Your Part - Elkridge', 'Elkridge', 'MD', 39.2, -76.7, ${staleAt}),
        ('pyp', '9999', 'Pick Your Part - Fresh', 'Baltimore', 'MD', 39.3, -76.6, ${now - 1_000})`;

      yield* sql`INSERT INTO search.yard_point(source, location_code, service, lat, lng, vehicles) VALUES
        ('pyp', '1247', 'self_service', 39.2, -76.7, 1),
        ('pyp', '9999', 'self_service', 39.3, -76.6, 1)`;

      yield* sql`INSERT INTO inventory.vehicle(
          vin, source, location_code, location_name, location_city, state, state_abbr,
          year, make, model, lat, lng, first_seen_at, last_seen_at
        ) VALUES (
          '1FTFW1ET000000001', 'pyp', '1247', 'Pick Your Part - Elkridge', 'Elkridge', 'Maryland', 'MD',
          2015, 'Ford', 'F-150', 39.2, -76.7, ${staleAt}, ${staleAt}
        )`;

      const staleContext = makeSeededContext(1, staleAt);
      const basePath = staleContext.yard.path.href;

      yield* sql`INSERT INTO inventory.native_yard_directory (singleton, inputs, committed_at, taxonomy, catalog)
        VALUES (true, '[]'::jsonb, ${staleAt}, ${JSON.stringify(taxonomySeed)}::jsonb,
          '{"hubs":[],"makes":[],"chains":[],"legacyPypPaths":{}}'::jsonb)`;

      yield* sql`INSERT INTO inventory.native_yard_context (path, source, code, context)
        VALUES (${basePath}, 'pyp', '1247', ${JSON.stringify(staleContext)}::jsonb)`;

      const r2 = memoryBucket();
      const edge = memoryEdgeCache();
      const store = PublishedSnapshotCache.createStore<readonly (typeof YardListingRow.Type)[]>(2);
      const readCache = YardReadCache.create({ visibilityTtlMs: 60_000 });
      const recorder = recordPgliteQueries(pg);

      try {
        // 1. Yard is hidden (>14d stale self-service) -> renders dormant, caches visibility.
        const hiddenRes = HttpServerResponse.toWeb(
          yield* readYardPage(basePath, parseRoute(basePath), "canonical", {
            snapshotBucket: r2.bucket,
            edgeCache: edge.cache,
            store,
            readCache,
          }),
        );

        expect(hiddenRes.status).toBe(200);

        const hiddenDoc = yield* Schema.decodeUnknownEffect(YardResponseDocument)(
          yield* Effect.promise(() => hiddenRes.json()),
        );

        expect(hiddenDoc.title).not.toContain("1 Vehicle");

        // 2. Publish fresh inventory for this yard within the 60s visibility TTL.
        const freshAt = Date.now() + 5_000;

        yield* sql`INSERT INTO inventory.crawl_publication(source, yard, day, started_at, digest, accepted, observed, committed_at)
          VALUES ('pyp', '1247', '2026-12-28', ${freshAt}, ${sha1}, 1, 1, ${freshAt})`;

        yield* sql`UPDATE inventory.yard SET updated_at = ${freshAt} WHERE source = 'pyp' AND code = '1247'`;

        const freshContext = makeSeededContext(1, freshAt);

        yield* sql`UPDATE inventory.native_yard_context SET context = ${JSON.stringify(freshContext)}::jsonb
          WHERE path = ${basePath}`;

        recorder.clear();

        const revivedRes = HttpServerResponse.toWeb(
          yield* readYardPage(basePath, parseRoute(basePath), "canonical", {
            snapshotBucket: r2.bucket,
            edgeCache: edge.cache,
            store,
            readCache,
          }),
        );

        expect(revivedRes.status).toBe(200);
        expect(recorder.queries.some((entry) => entry.sql.includes("search_visibility"))).toBe(
          true,
        );

        const revivedDoc = yield* Schema.decodeUnknownEffect(YardResponseDocument)(
          yield* Effect.promise(() => revivedRes.json()),
        );

        expect(revivedDoc.title).toContain("1 Vehicle");
        expect(revivedDoc.html).toContain("2015 Ford F-150");
      } finally {
        recorder.restore();
      }
    }).pipe(Effect.provide(PgliteClient.layer())),
  );
}, 30_000);

test("handles a concurrency burst on the same isolate without cross-request promise sharing", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* setupSchema;
      const sql = yield* SqlClient.SqlClient;
      const pg = yield* PgliteClient.PgliteClient;
      const t0 = Date.now() - 60_000;
      const sha = "b".repeat(64);
      const totalCars = 20;

      yield* sql`INSERT INTO inventory.search_visibility VALUES (true, ${t0}, '[]', ${JSON.stringify([{ source: "pyp", publishedAt: t0 }])})`;

      yield* sql`INSERT INTO inventory.yard_page_publication
        (singleton, context_sha256, facts_sha256, captured_at, pages, taxonomy)
        VALUES (true, ${sha}, ${sha}, ${t0}, 1, ${JSON.stringify(taxonomySeed)}::jsonb)`;

      yield* sql`INSERT INTO inventory.yard(source, code, name, city, state, lat, lng, updated_at)
        VALUES ('pyp', '1247', 'Pick Your Part - Elkridge', 'Elkridge', 'MD', 39.2, -76.7, ${t0})`;

      yield* sql`INSERT INTO inventory.crawl_publication(source, yard, day, started_at, digest, accepted, observed, committed_at)
        VALUES ('pyp', '1247', '2026-12-28', ${t0}, ${sha}, ${totalCars}, ${totalCars}, ${t0})`;

      for (let i = 0; i < totalCars; i += 1) {
        const make = i < 12 ? "Ford" : "Honda";
        const model = i < 8 ? "F-150" : i < 12 ? "Mustang" : "Civic";
        const vin = `1FTFW1ET${String(i).padStart(9, "0")}`;

        yield* sql`INSERT INTO inventory.vehicle(
            vin, source, location_code, location_name, location_city, state, state_abbr,
            year, make, model, lat, lng, first_seen_at, last_seen_at
          ) VALUES (
            ${vin}, 'pyp', '1247', 'Pick Your Part - Elkridge', 'Elkridge', 'Maryland', 'MD',
            ${2010 + (i % 10)}, ${make}, ${model}, 39.2, -76.7, ${t0}, ${t0}
          )`;
      }

      const context0 = makeSeededContext(totalCars, t0);
      const basePath = context0.yard.path.href;

      yield* sql`INSERT INTO inventory.native_yard_directory (singleton, inputs, committed_at, taxonomy, catalog)
        VALUES (true, '[]'::jsonb, ${t0}, ${JSON.stringify(taxonomySeed)}::jsonb,
          '{"hubs":[],"makes":[],"chains":[],"legacyPypPaths":{}}'::jsonb)`;

      yield* sql`INSERT INTO inventory.native_yard_context (path, source, code, context)
        VALUES (${basePath}, 'pyp', '1247', ${JSON.stringify(context0)}::jsonb)`;

      const r2 = memoryBucket();
      const edge = memoryEdgeCache();
      const store = PublishedSnapshotCache.createStore<readonly (typeof YardListingRow.Type)[]>(2);
      const readCache = YardReadCache.create();

      const routes = [
        basePath,
        `${basePath}/make/ford`,
        `${basePath}/make/ford/model/f-150`,
        `${basePath}/make/honda`,
      ];

      // Start one fiber and interrupt it mid-flight alongside 24 concurrent requests on the same isolate.
      const interruptedFiber = yield* Effect.forkChild(
        readYardPage(basePath, parseRoute(basePath), "canonical", {
          snapshotBucket: r2.bucket,
          edgeCache: edge.cache,
          store,
          readCache,
        }),
      );

      const burstFibers = yield* Effect.forEach(
        Array.from({ length: 24 }, (_, idx) => routes[idx % routes.length] ?? basePath),
        (reqPath) =>
          Effect.forkChild(
            readYardPage(reqPath, parseRoute(reqPath), "canonical", {
              snapshotBucket: r2.bucket,
              edgeCache: edge.cache,
              store,
              readCache,
            }),
          ),
      );

      yield* Fiber.interrupt(interruptedFiber);

      const responses = yield* Effect.forEach(burstFibers, (fiber) => Fiber.join(fiber));

      for (const response of responses) {
        expect(HttpServerResponse.toWeb(response).status).toBe(200);
      }

      // After the burst, the isolate cache is warm and serves subsequent reads in 1 query.
      const recorder = recordPgliteQueries(pg);

      try {
        const followUp = HttpServerResponse.toWeb(
          yield* readYardPage(
            `${basePath}/make/ford`,
            parseRoute(`${basePath}/make/ford`),
            "canonical",
            {
              snapshotBucket: r2.bucket,
              edgeCache: edge.cache,
              store,
              readCache,
            },
          ),
        );

        expect(followUp.status).toBe(200);
        expect(recorder.queries).toHaveLength(1);
      } finally {
        recorder.restore();
      }
    }).pipe(Effect.provide(PgliteClient.layer())),
  );
}, 30_000);
