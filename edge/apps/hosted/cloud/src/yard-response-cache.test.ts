import { PgliteClient } from "@effect/sql-pglite";
import { VehicleKey } from "@junkyard-index/inventory/vehicle-key";
import { YardContext } from "@junkyard-index/inventory/yard-context";
import { YardDetailRoute } from "@junkyard-index/inventory/yard-detail-route";
import { YardListingRow } from "@junkyard-index/inventory/yard-listing";
import { YardPage } from "@junkyard-index/inventory/yard-page";
import { renderYardView } from "@junkyard-index/marketing/yard-view";
import { expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import { HttpServerResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import {
  PublishedSnapshotCache,
  type EdgeCache,
  type SnapshotBucket,
} from "./infrastructure/published-snapshot-cache.ts";
import { createCrawlerPublication } from "./migrations/crawler-publication.ts";
import {
  addLegacyInventoryPaths,
  createDirectorySitemaps,
} from "./migrations/directory-sitemap.ts";
import { createInventory } from "./migrations/inventory.ts";
import { createNativeYardDirectory } from "./migrations/native-yard-directory.ts";
import { addPublicationClock } from "./migrations/publication-clock.ts";
import { createSearchVisibility } from "./migrations/search-visibility.ts";
import { createSourceCensus } from "./migrations/source-census.ts";
import { createYardPageContexts } from "./migrations/yard-page-context.ts";
import { createYardPathRedirect } from "./migrations/yard-path-redirect.ts";
import { readYardPage, yardSnapshotVersion } from "./yard-response.ts";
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
