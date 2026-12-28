import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { PgliteClient } from "@effect/sql-pglite";
import { expect, test } from "bun:test";
import { Clock, Effect, Exit } from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { addMakeBoard, addMakeCatalog, createCarCatalog } from "./migrations/car-catalog.ts";
import { createCrawlerPublication } from "./migrations/crawler-publication.ts";
import {
  addChainPages,
  addLegacyInventoryPaths,
  addRegionPages,
  createDirectorySitemaps,
} from "./migrations/directory-sitemap.ts";
import { createInventory } from "./migrations/inventory.ts";
import { addModelCatalog } from "./migrations/model-catalog.ts";
import { createModelDocuments } from "./migrations/model-documents.ts";
import { createNativeYardDirectory } from "./migrations/native-yard-directory.ts";
import { addPublicationClock } from "./migrations/publication-clock.ts";
import { createSearchVisibility } from "./migrations/search-visibility.ts";
import { createSourceCensus } from "./migrations/source-census.ts";
import { createSourcePause } from "./migrations/source-pause.ts";
import { createYardPageContexts } from "./migrations/yard-page-context.ts";
import { readSiteCatalog } from "./site-catalog.ts";
import {
  SITE_CATALOG_CACHE_FORMAT_VERSION,
  SITE_CATALOG_CACHE_PREFIX,
  SiteCatalogCacheError,
  type SiteCatalogCacheStore,
  computeSiteCatalogProjectionSha256,
  decodeSiteCatalogSnapshot,
  encodeSiteCatalogSnapshot,
  hashSerializedSiteCatalog,
  readCachedSiteCatalog,
  readSiteCatalogWatermark,
  serializeSiteCatalog,
  siteCatalogCacheKey,
} from "./site-catalog-cache.ts";

const FIXED_NOW = 1_797_830_000_000;
const FIXTURE_SHA = "a".repeat(64);
const PROJECTION_SHA = "1".repeat(64);

const setupCatalogSchema = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`CREATE TABLE effect_sql_migrations (migration_id integer PRIMARY KEY)`;
  yield* sql`INSERT INTO effect_sql_migrations(migration_id) SELECT generate_series(1, 37)`;
  yield* createInventory;
  yield* createCarCatalog;
  yield* createDirectorySitemaps;
  yield* addLegacyInventoryPaths;
  yield* addMakeBoard;
  yield* addChainPages;
  yield* addRegionPages;
  yield* addMakeCatalog;
  yield* createCrawlerPublication;
  yield* addPublicationClock;
  yield* createYardPageContexts;
  yield* createSearchVisibility;
  yield* addModelCatalog;
  yield* createModelDocuments;
  yield* createSourceCensus;
  yield* createNativeYardDirectory;
  yield* createSourcePause;
});

const seedBaseCatalog = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const taxonomy = JSON.stringify([
    { key: "ford", name: "Ford", slug: "ford", models: [{ name: "F-150", slug: "f-150" }] },
  ]);

  yield* sql`INSERT INTO inventory.search_visibility VALUES(true, ${FIXED_NOW}, '[]', ${JSON.stringify([{ source: "wrenchapart", publishedAt: FIXED_NOW }])})`;
  yield* sql`INSERT INTO inventory.directory_sitemap(kind, entries, projection_sequence, captured_at, capture_sha256, chain_pages, region_pages)
    VALUES ('chains', '[]', 1, ${FIXED_NOW}, ${FIXTURE_SHA}, '[]', NULL),
      ('hubs', '[]', 1, ${FIXED_NOW}, ${FIXTURE_SHA}, NULL, '{"regions":[],"current":0,"latest":null,"stale":null}')`;
  yield* sql`INSERT INTO inventory.car_sitemap(singleton, paths, captured_at, projection_sequence, capture_sha256, make_board, make_catalog)
    VALUES (true, '{}', ${FIXED_NOW}, 0, ${FIXTURE_SHA}, '[]', '{"history":[],"routes":{"live":[],"retired":{}},"pages":[]}')`;
  yield* sql`INSERT INTO inventory.model_publication(singleton, captured_at, page_count, routes)
    VALUES (true, ${FIXED_NOW}, 1, '{"live":[],"retired":{}}')`;
  yield* sql`INSERT INTO inventory.yard(source, code, name, city, state, lat, lng, updated_at) VALUES
    ('wrenchapart', 'belton', 'Wrench-A-Part - Belton', 'Belton', 'TX', 31.05, -97.46, ${FIXED_NOW})`;
  yield* sql`INSERT INTO inventory.crawl_publication(source, yard, day, started_at, digest, accepted, observed, committed_at)
    VALUES ('wrenchapart', 'belton', '2026-12-21'::date, ${FIXED_NOW - 1000}, ${FIXTURE_SHA}, 1, 1, ${FIXED_NOW})`;
  yield* sql`INSERT INTO inventory.yard_page_publication(singleton, context_sha256, facts_sha256, captured_at, pages, taxonomy)
    VALUES(true, ${FIXTURE_SHA}, ${FIXTURE_SHA}, ${FIXED_NOW}, 1, ${taxonomy}::jsonb)`;
  yield* sql`INSERT INTO inventory.native_yard_directory(singleton, inputs, committed_at, taxonomy, catalog)
    VALUES(true, '[]'::jsonb, ${FIXED_NOW}, ${taxonomy}::jsonb, '{"hubs":[],"makes":[],"chains":[],"legacyPypPaths":[]}'::jsonb)`;
  yield* sql`INSERT INTO inventory.vehicle(
      vin, source, location_code, location_name, location_city, state, state_abbr,
      year, make, model, lat, lng, first_seen_at, last_seen_at
    ) VALUES
      ('1FAHP3FN6BW100001', 'wrenchapart', 'belton', 'Wrench-A-Part - Belton', 'Belton', 'Texas', 'TX',
       2018, 'Ford', 'F-150', 31.05, -97.46, ${FIXED_NOW}, ${FIXED_NOW})`;
});

function createMemoryStore() {
  const objects = new Map<string, Uint8Array>();
  const gets: string[] = [];

  const puts: Array<{ readonly key: string; readonly overwrite: boolean; readonly bytes: number }> =
    [];

  const store: SiteCatalogCacheStore = {
    get: (key) =>
      Effect.sync(() => {
        gets.push(key);

        return objects.get(key) ?? null;
      }),
    put: (key, body, overwrite) =>
      Effect.sync(() => {
        puts.push({ key, overwrite, bytes: body.byteLength });

        if (!overwrite && objects.has(key)) return;
        objects.set(key, new Uint8Array(body));
      }),
  };

  return { store, objects, gets, puts };
}

function fieldDigests(catalog: ReturnType<typeof serializeSiteCatalog>) {
  const digest = (value: string) => createHash("sha256").update(value).digest("hex");

  return {
    landing: digest(catalog.landing),
    carSitemap: digest(catalog.carSitemap),
    modelCatalog: digest(catalog.modelCatalog),
    makes: digest(catalog.makes),
    board: digest(catalog.board),
    chains: digest(catalog.chains),
    regions: digest(catalog.regions),
  };
}

test("write-through cache miss -> write -> hit returns byte-for-byte identical catalog output", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const clock = yield* TestClock.make();
      yield* clock.adjust(FIXED_NOW);
      yield* setupCatalogSchema;
      yield* seedBaseCatalog;

      const withClock = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(Effect.provideService(Clock.Clock, clock));

      const uncached = serializeSiteCatalog(yield* withClock(readSiteCatalog));
      const memory = createMemoryStore();
      let dbReads = 0;

      const countedRead = Effect.gen(function* () {
        dbReads += 1;

        return yield* readSiteCatalog;
      });

      const miss = yield* withClock(
        readCachedSiteCatalog(memory.store, PROJECTION_SHA, countedRead),
      );

      expect(miss.source).toBe("database");
      expect(miss.reason).toBe("cache_miss");
      expect(miss.key?.startsWith(SITE_CATALOG_CACHE_PREFIX)).toBe(true);
      expect(dbReads).toBe(1);
      expect(memory.puts).toHaveLength(1);
      expect(miss.catalog).toEqual(uncached);

      const hit = yield* withClock(
        readCachedSiteCatalog(memory.store, PROJECTION_SHA, countedRead),
      );

      expect(hit.source).toBe("r2_cache");
      expect(hit.reason).toBe("cache_hit");
      expect(hit.key).toBe(miss.key);
      expect(dbReads).toBe(1);
      expect(memory.puts).toHaveLength(1);

      // Byte-for-byte equality across all 7 serialized build inputs and their SHA-256 digests.
      expect(hit.catalog).toEqual(uncached);
      expect(fieldDigests(hit.catalog)).toEqual(fieldDigests(uncached));
      expect(hashSerializedSiteCatalog(hit.catalog)).toBe(hashSerializedSiteCatalog(uncached));
    }).pipe(Effect.scoped, Effect.provide(PgliteClient.layer({}))),
  );
});

test("watermark invalidates on publication, yard edit, visibility change, baseline change, and stale-label clock boundary", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const clock = yield* TestClock.make();
      yield* clock.adjust(FIXED_NOW);
      yield* setupCatalogSchema;
      yield* seedBaseCatalog;
      const sql = yield* SqlClient.SqlClient;

      const withClock = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(Effect.provideService(Clock.Clock, clock));

      const memory = createMemoryStore();
      let dbReads = 0;

      const countedRead = Effect.gen(function* () {
        dbReads += 1;

        return yield* readSiteCatalog;
      });

      const first = yield* withClock(
        readCachedSiteCatalog(memory.store, PROJECTION_SHA, countedRead),
      );

      expect(first.reason).toBe("cache_miss");
      expect(dbReads).toBe(1);

      // 1. New crawl publication + new vehicle invalidates watermark.
      yield* clock.adjust(1000);
      yield* sql`INSERT INTO inventory.vehicle(
          vin, source, location_code, location_name, location_city, state, state_abbr,
          year, make, model, lat, lng, first_seen_at, last_seen_at
        ) VALUES
          ('1FAHP3FN6BW100002', 'wrenchapart', 'belton', 'Wrench-A-Part - Belton', 'Belton', 'Texas', 'TX',
           2019, 'Ford', 'F-150', 31.05, -97.46, ${FIXED_NOW + 1000}, ${FIXED_NOW + 1000})`;
      yield* sql`INSERT INTO inventory.crawl_publication(source, yard, day, started_at, digest, accepted, observed, committed_at)
        VALUES ('wrenchapart', 'belton', '2026-12-22'::date, ${FIXED_NOW + 500}, ${FIXTURE_SHA}, 2, 2, ${FIXED_NOW + 1000})`;

      const afterPub = yield* withClock(
        readCachedSiteCatalog(memory.store, PROJECTION_SHA, countedRead),
      );

      expect(afterPub.reason).toBe("cache_miss");
      expect(afterPub.key).not.toBe(first.key);
      expect(dbReads).toBe(2);
      expect(afterPub.catalog).toEqual(serializeSiteCatalog(yield* withClock(readSiteCatalog)));

      // Second read at the new publication hits cache.
      const afterPubHit = yield* withClock(
        readCachedSiteCatalog(memory.store, PROJECTION_SHA, countedRead),
      );

      expect(afterPubHit.reason).toBe("cache_hit");
      expect(dbReads).toBe(2);

      // 2. Yard metadata edit (operator changed without bumping updated_at) invalidates watermark.
      yield* sql`UPDATE inventory.yard SET operator = 'Wrench-A-Part' WHERE source = 'wrenchapart' AND code = 'belton'`;
      const wmAfterYard = yield* withClock(readSiteCatalogWatermark);

      const afterYard = yield* withClock(
        readCachedSiteCatalog(memory.store, PROJECTION_SHA, countedRead),
      );

      expect(afterYard.reason).toBe("cache_miss");
      expect(afterYard.key).not.toBe(afterPub.key);
      expect(dbReads).toBe(3);

      // 3. Yard arrival baseline change invalidates watermark.
      yield* sql`INSERT INTO inventory.yard_arrival_baseline(source, location_code, established_at)
        VALUES ('wrenchapart', 'belton', ${FIXED_NOW})`;
      const wmAfterBaseline = yield* withClock(readSiteCatalogWatermark);
      expect(wmAfterBaseline.watermarkSha256).not.toBe(wmAfterYard.watermarkSha256);

      // 4. Search visibility owner_hidden update invalidates watermark.
      yield* sql`UPDATE inventory.search_visibility SET owner_hidden = '["aero"]'::jsonb WHERE singleton`;
      const wmAfterVis = yield* withClock(readSiteCatalogWatermark);
      expect(wmAfterVis.watermarkSha256).not.toBe(wmAfterBaseline.watermarkSha256);

      // 5. Advancing clock across the 3-day stale label boundary invalidates watermark and matches DB output.
      yield* clock.adjust(3 * 86_400_000 + 2_000);
      const wmStale = yield* withClock(readSiteCatalogWatermark);
      expect(wmStale.watermark.stale3dCount).toBeGreaterThan(wmAfterVis.watermark.stale3dCount);
      expect(wmStale.watermarkSha256).not.toBe(wmAfterVis.watermarkSha256);

      const staleMiss = yield* withClock(
        readCachedSiteCatalog(memory.store, PROJECTION_SHA, countedRead),
      );

      const staleDirect = serializeSiteCatalog(yield* withClock(readSiteCatalog));
      expect(staleMiss.reason).toBe("cache_miss");
      expect(staleMiss.catalog).toEqual(staleDirect);
    }).pipe(Effect.scoped, Effect.provide(PgliteClient.layer({}))),
  );
});

test("projectionSha256 tracks transitive projection imports and decode validates formatVersion, projection, watermark, and payloadSha256", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jyi-projection-test-"));

  try {
    writeFileSync(join(dir, "helper.ts"), "export const version = 1;\n");
    writeFileSync(
      join(dir, "entry.ts"),
      'import { version } from "./helper.ts";\nexport const out = version;\n',
    );

    const hashA = computeSiteCatalogProjectionSha256(dir, ["entry.ts"]);
    const hashRepeat = computeSiteCatalogProjectionSha256(dir, ["entry.ts"]);
    expect(hashA).toBe(hashRepeat);

    writeFileSync(join(dir, "helper.ts"), "export const version = 2;\n");
    const hashB = computeSiteCatalogProjectionSha256(dir, ["entry.ts"]);
    expect(hashB).not.toBe(hashA);

    const watermarkSha = "2".repeat(64);
    expect(siteCatalogCacheKey(SITE_CATALOG_CACHE_FORMAT_VERSION, hashA, watermarkSha)).not.toBe(
      siteCatalogCacheKey(SITE_CATALOG_CACHE_FORMAT_VERSION, hashB, watermarkSha),
    );
    expect(siteCatalogCacheKey(1, hashA, watermarkSha)).not.toBe(
      siteCatalogCacheKey(2, hashA, watermarkSha),
    );

    const sample = {
      landing: '{"yards":[],"recentVehicles":[],"regions":[],"chains":[]}',
      carSitemap: '{"paths":[],"published":0}',
      modelCatalog: '{"capturedAt":0,"pages":[],"routes":{"live":[],"retired":{}}}',
      makes: '{"pages":[],"routes":{"live":[],"retired":{}}}',
      board: "[]",
      chains: "[]",
      regions: '{"regions":[],"current":0,"latest":null,"stale":null}',
    };

    const encoded = encodeSiteCatalogSnapshot(hashA, watermarkSha, sample);

    const decoded = await Effect.runPromise(
      decodeSiteCatalogSnapshot(encoded, hashA, watermarkSha),
    );

    expect(decoded).toEqual(sample);

    // Reject mismatched projectionSha256.
    const badProjection = await Effect.runPromiseExit(
      decodeSiteCatalogSnapshot(encoded, hashB, watermarkSha),
    );

    expect(Exit.isFailure(badProjection)).toBe(true);

    // Reject mismatched watermarkSha256.
    const badWatermark = await Effect.runPromiseExit(
      decodeSiteCatalogSnapshot(encoded, hashA, "3".repeat(64)),
    );

    expect(Exit.isFailure(badWatermark)).toBe(true);

    // Reject unsupported formatVersion.
    const wrongVersionBytes = gzipSync(
      Buffer.from(
        JSON.stringify({
          formatVersion: 2,
          projectionSha256: hashA,
          watermarkSha256: watermarkSha,
          payloadSha256: hashSerializedSiteCatalog(sample),
          catalog: sample,
        }),
        "utf8",
      ),
    );

    const badVersion = await Effect.runPromiseExit(
      decodeSiteCatalogSnapshot(wrongVersionBytes, hashA, watermarkSha),
    );

    expect(Exit.isFailure(badVersion)).toBe(true);

    // Reject tampered payloadSha256.
    const tamperedBytes = gzipSync(
      Buffer.from(
        JSON.stringify({
          formatVersion: SITE_CATALOG_CACHE_FORMAT_VERSION,
          projectionSha256: hashA,
          watermarkSha256: watermarkSha,
          payloadSha256: "f".repeat(64),
          catalog: sample,
        }),
        "utf8",
      ),
    );

    const badChecksum = await Effect.runPromiseExit(
      decodeSiteCatalogSnapshot(tamperedBytes, hashA, watermarkSha),
    );

    expect(Exit.isFailure(badChecksum)).toBe(true);

    // Reject corrupt gzip bytes.
    const badGzip = await Effect.runPromiseExit(
      decodeSiteCatalogSnapshot(new Uint8Array([1, 2, 3, 4]), hashA, watermarkSha),
    );

    expect(Exit.isFailure(badGzip)).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("falls back automatically to database when R2 is disabled, unreachable, write fails, or snapshot is corrupt", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const clock = yield* TestClock.make();
      yield* clock.adjust(FIXED_NOW);
      yield* setupCatalogSchema;
      yield* seedBaseCatalog;
      const sql = yield* SqlClient.SqlClient;

      const withClock = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(Effect.provideService(Clock.Clock, clock));

      const expected = serializeSiteCatalog(yield* withClock(readSiteCatalog));

      // 1. Cache disabled (store = null).
      const disabled = yield* withClock(
        readCachedSiteCatalog(null, PROJECTION_SHA, readSiteCatalog),
      );

      expect(disabled.source).toBe("database");
      expect(disabled.reason).toBe("cache_disabled");
      expect(disabled.catalog).toEqual(expected);

      // 2. R2 GET and PUT both fail -> still succeeds with exact DB catalog.
      const failingStore: SiteCatalogCacheStore = {
        get: () =>
          Effect.fail(
            new SiteCatalogCacheError({
              reason: "r2_get_failed",
              message: "simulated network outage",
            }),
          ),
        put: () =>
          Effect.fail(
            new SiteCatalogCacheError({
              reason: "r2_put_failed",
              message: "simulated write outage",
            }),
          ),
      };

      const outage = yield* withClock(
        readCachedSiteCatalog(failingStore, PROJECTION_SHA, readSiteCatalog),
      );

      expect(outage.source).toBe("database");
      expect(outage.reason).toBe("r2_read_failed");
      expect(outage.catalog).toEqual(expected);

      // 3. Corrupt snapshot in R2 -> falls back to DB and self-heals via overwrite PUT.
      const memory = createMemoryStore();
      const { watermarkSha256 } = yield* withClock(readSiteCatalogWatermark);

      const key = siteCatalogCacheKey(
        SITE_CATALOG_CACHE_FORMAT_VERSION,
        PROJECTION_SHA,
        watermarkSha256,
      );

      memory.objects.set(key, new Uint8Array([0, 1, 2, 3]));

      const healed = yield* withClock(
        readCachedSiteCatalog(memory.store, PROJECTION_SHA, readSiteCatalog),
      );

      expect(healed.source).toBe("database");
      expect(healed.reason).toBe("cache_invalid");
      expect(healed.catalog).toEqual(expected);
      expect(memory.puts).toHaveLength(1);
      expect(memory.puts[0]?.overwrite).toBe(true);

      // Subsequent read uses the healed snapshot without touching full catalog scan.
      let readsAfterHeal = 0;

      const hitAfterHeal = yield* withClock(
        readCachedSiteCatalog(
          memory.store,
          PROJECTION_SHA,
          Effect.gen(function* () {
            readsAfterHeal += 1;

            return yield* readSiteCatalog;
          }),
        ),
      );

      expect(hitAfterHeal.source).toBe("r2_cache");
      expect(hitAfterHeal.reason).toBe("cache_hit");
      expect(readsAfterHeal).toBe(0);
      expect(hitAfterHeal.catalog).toEqual(expected);

      // 4. Watermark advances mid-read -> returns DB catalog and skips writing torn snapshot.
      const raceStore = createMemoryStore();

      const racingRead = Effect.gen(function* () {
        const result = yield* readSiteCatalog;
        yield* sql`INSERT INTO inventory.crawl_publication(source, yard, day, started_at, digest, accepted, observed, committed_at)
          VALUES ('wrenchapart', 'belton', '2026-12-23'::date, ${FIXED_NOW + 2000}, ${FIXTURE_SHA}, 1, 1, ${FIXED_NOW + 3000})`;

        return result;
      });

      const raced = yield* withClock(
        readCachedSiteCatalog(raceStore.store, PROJECTION_SHA, racingRead),
      );

      expect(raced.source).toBe("database");
      expect(raced.reason).toBe("cache_miss");
      expect(raced.catalog).toEqual(expected);
      expect(raceStore.puts).toHaveLength(0);
    }).pipe(Effect.scoped, Effect.provide(PgliteClient.layer({}))),
  );
});

test("computeSiteCatalogProjectionSha256 resolves the real site-catalog import closure deterministically", () => {
  const first = computeSiteCatalogProjectionSha256();
  const second = computeSiteCatalogProjectionSha256();

  expect(first).toMatch(/^[0-9a-f]{64}$/u);
  expect(second).toBe(first);
});
