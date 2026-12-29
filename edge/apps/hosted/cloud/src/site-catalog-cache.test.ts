import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { fromApiToken } from "@distilled.cloud/cloudflare/Credentials";
import { PgliteClient } from "@effect/sql-pglite";
import { expect, test } from "bun:test";
import { Clock, Effect, Logger } from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { createAuth } from "./migrations/auth.ts";
import { addMakeBoard, addMakeCatalog, createCarCatalog } from "./migrations/car-catalog.ts";
import { createCrawlerPublication } from "./migrations/crawler-publication.ts";
import { createDefaultCountReceipt } from "./migrations/default-count-receipt.ts";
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
import { addVehicleSpecFilters } from "./migrations/search-vehicle-specs.ts";
import { createSearch } from "./migrations/search.ts";
import { createSourceCensus } from "./migrations/source-census.ts";
import { createYardOs } from "./migrations/yard-os.ts";
import { createYardPageContexts } from "./migrations/yard-page-context.ts";
import {
  computeSiteCatalogCodeHash,
  r2SiteCatalogStore,
  readCachedSiteCatalog,
  readSiteCatalogWatermark,
  type SiteCatalogCacheStore,
} from "./site-catalog-cache.ts";
import { readSiteCatalog } from "./site-catalog.ts";
import { crushYardOsVehicle, publishYardOsVehicle } from "./yard-os/publish.ts";
import { createYardProfile, type YardOsOperator } from "./yard-os/service.ts";

const FIXED_NOW = Date.UTC(2026, 11, 21, 12, 0, 0);
const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
const CF_ACCOUNT = "2eb48085dd191ee2016d4a0d28498a68";

const setupCatalogFixture = Effect.gen(function* () {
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

  const taxonomy = JSON.stringify([
    { key: "ford", name: "Ford", slug: "ford", models: [{ name: "F-150", slug: "f-150" }] },
  ]);

  yield* sql`INSERT INTO inventory.search_visibility VALUES(true, ${FIXED_NOW}, '[]', ${JSON.stringify([{ source: "wrenchapart", publishedAt: FIXED_NOW }])})`;
  yield* sql`INSERT INTO inventory.directory_sitemap(kind, entries, projection_sequence, captured_at, capture_sha256, chain_pages, region_pages)
    VALUES ('chains', '[]', 1, ${FIXED_NOW}, ${SHA_A}, '[]', NULL),
      ('hubs', '[]', 1, ${FIXED_NOW}, ${SHA_A}, NULL, '{"regions":[],"current":0,"latest":null,"stale":null}')`;
  yield* sql`INSERT INTO inventory.car_sitemap(singleton, paths, captured_at, projection_sequence, capture_sha256, make_board, make_catalog)
    VALUES (true, '{}', ${FIXED_NOW}, 0, ${SHA_A}, '[]', '{"history":[],"routes":{"live":[],"retired":{}},"pages":[]}')`;
  yield* sql`INSERT INTO inventory.model_publication(singleton, captured_at, page_count, routes)
    VALUES (true, ${FIXED_NOW}, 1, '{"live":[],"retired":{}}')`;
  yield* sql`INSERT INTO inventory.yard(source, code, name, city, state, lat, lng, updated_at) VALUES
    ('wrenchapart', 'belton', 'Wrench-A-Part - Belton', 'Belton', 'TX', 31.05, -97.46, ${FIXED_NOW}),
    ('pyp', 'austin', 'LKQ Pick Your Part - Austin', 'Austin', 'TX', 30.26, -97.74, ${FIXED_NOW})`;
  yield* sql`INSERT INTO inventory.crawl_publication(source, yard, day, started_at, digest, accepted, observed, committed_at)
    VALUES ('wrenchapart', 'belton', '2026-12-21'::date, ${FIXED_NOW - 1000}, ${SHA_A}, 1, 1, ${FIXED_NOW}),
      ('pyp', 'austin', '2026-12-21'::date, ${FIXED_NOW - 1000}, ${SHA_A}, 1, 1, ${FIXED_NOW})`;
  yield* sql`INSERT INTO inventory.yard_page_publication(singleton, context_sha256, facts_sha256, captured_at, pages, taxonomy)
    VALUES(true, ${SHA_A}, ${SHA_A}, ${FIXED_NOW}, 1, ${taxonomy}::jsonb)`;
  yield* sql`INSERT INTO inventory.yard_page_context(path, source, code, context)
    VALUES('/junkyards/texas/wrench-a-part-belton', 'wrenchapart', 'belton',
      ${JSON.stringify({ yard: { source: "wrenchapart", code: "belton", path: { href: "/junkyards/texas/wrench-a-part-belton" }, check: { at: FIXED_NOW } } })}::jsonb)`;
  yield* sql`INSERT INTO inventory.native_yard_directory(singleton, inputs, committed_at, taxonomy, catalog)
    VALUES(true, '[]'::jsonb, NULL, NULL, NULL)`;
  yield* sql`INSERT INTO inventory.vehicle(
      vin, source, location_code, location_name, location_city, state, state_abbr,
      year, make, model, lat, lng, first_seen_at, last_seen_at
    ) VALUES
      ('1FAHP3FN6BW100001', 'wrenchapart', 'belton', 'Wrench-A-Part - Belton', 'Belton', 'Texas', 'TX',
       2018, 'Ford', 'F-150', 31.05, -97.46, ${FIXED_NOW}, ${FIXED_NOW}),
      ('1FAHP3FN6BW100002', 'pyp', 'austin', 'LKQ Pick Your Part - Austin', 'Austin', 'Texas', 'TX',
       2019, 'Ford', 'F-150', 30.26, -97.74, ${FIXED_NOW}, ${FIXED_NOW})`;
});

function createMemoryStore() {
  const objects = new Map<string, Uint8Array>();
  let gets = 0;
  let puts = 0;

  const store: SiteCatalogCacheStore = {
    get: (key) =>
      Effect.sync(() => {
        gets += 1;

        return objects.get(key) ?? null;
      }),
    put: (key, body) =>
      Effect.sync(() => {
        puts += 1;
        objects.set(key, Uint8Array.from(body));
      }),
  };

  return { store, objects, counts: () => ({ gets, puts }) };
}

function createLogCollector() {
  const lines: string[] = [];

  const layer = Logger.layer([
    Logger.make(({ message }) => {
      lines.push(Array.isArray(message) ? message.map(String).join(" ") : String(message));
    }),
  ]);

  return { lines, layer };
}

test("cache hit returns identical SiteCatalog without scanning inventory.vehicle", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const clock = yield* TestClock.make();
      yield* clock.adjust(FIXED_NOW);
      yield* setupCatalogFixture;

      const sql = yield* SqlClient.SqlClient;
      const mem = createMemoryStore();
      const uncached = yield* readSiteCatalog.pipe(Effect.provideService(Clock.Clock, clock));

      const first = yield* readCachedSiteCatalog("production", mem.store, "code-v1").pipe(
        Effect.provideService(Clock.Clock, clock),
      );

      expect(first).toEqual(uncached);
      expect(mem.counts()).toEqual({ gets: 1, puts: 1 });
      expect([...mem.objects.keys()][0]?.startsWith("page-cache/v1/site-catalog/production/")).toBe(
        true,
      );

      // Dropping inventory.vehicle proves zero vehicle scans run on a cache hit.
      yield* sql`DROP TABLE inventory.vehicle`;

      const second = yield* readCachedSiteCatalog("production", mem.store, "code-v1").pipe(
        Effect.provideService(Clock.Clock, clock),
      );

      expect(second).toEqual(uncached);
      expect(mem.counts()).toEqual({ gets: 2, puts: 1 });
    }).pipe(Effect.scoped, Effect.provide(PgliteClient.layer({}))),
  );
});

test("invalidates cache on new publication, UTC date rollover, visibility, yard metadata, context, and code hash changes", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const clock = yield* TestClock.make();
      yield* clock.adjust(FIXED_NOW);
      yield* setupCatalogFixture;

      const sql = yield* SqlClient.SqlClient;
      const mem = createMemoryStore();

      const run = (stage: string, codeHash: string) =>
        readCachedSiteCatalog(stage, mem.store, codeHash).pipe(
          Effect.provideService(Clock.Clock, clock),
        );

      const initial = yield* run("production", "code-v1");

      expect(mem.counts().puts).toBe(1);

      // Stage isolation: pr-999 misses and uses its own prefix without touching production keys.
      yield* run("pr-999", "code-v1");
      expect(mem.counts().puts).toBe(2);
      expect(
        [...mem.objects.keys()].some((k) => k.startsWith("page-cache/v1/site-catalog/pr-999/")),
      ).toBe(true);

      // Code hash change -> miss.
      yield* run("production", "code-v2");
      expect(mem.counts().puts).toBe(3);

      // UTC date rollover -> miss.
      yield* clock.adjust(24 * 3_600_000);
      yield* run("production", "code-v2");
      expect(mem.counts().puts).toBe(4);

      // Mid-day 3-day stale label threshold crossing -> miss with updated label.
      yield* clock.adjust(2 * 24 * 3_600_000 + 60_000);
      const stale = yield* run("production", "code-v2");

      expect(mem.counts().puts).toBe(5);
      expect(stale.regions.stale).not.toBe(initial.regions.stale);

      // Search visibility change -> miss and hides pyp.
      yield* sql`UPDATE inventory.search_visibility SET owner_hidden = '["pyp"]'::jsonb WHERE singleton`;
      const hidden = yield* run("production", "code-v2");

      expect(mem.counts().puts).toBe(6);
      expect(hidden.landing.yards.map((y) => y.source)).toEqual(["wrenchapart"]);

      // Yard metadata change -> miss and reflects updated phone.
      yield* sql`UPDATE inventory.yard SET phone = '512-555-0101' WHERE source = 'wrenchapart' AND code = 'belton'`;
      const updatedYard = yield* run("production", "code-v2");

      expect(mem.counts().puts).toBe(7);
      expect(updatedYard.landing.yards[0]?.phone).toBe("512-555-0101");

      // yard_page_context check timestamp change -> miss.
      const fresher = FIXED_NOW + 3 * 24 * 3_600_000;
      yield* sql`UPDATE inventory.yard_page_context
        SET context = jsonb_set(context, '{yard,check}', ${JSON.stringify({ at: fresher })}::jsonb)
        WHERE source = 'wrenchapart' AND code = 'belton'`;
      yield* run("production", "code-v2");
      expect(mem.counts().puts).toBe(8);

      // New crawl publication -> miss and includes new vehicle.
      const pubAt = fresher + 1000;
      yield* sql`INSERT INTO inventory.vehicle(
          vin, source, location_code, location_name, location_city, state, state_abbr,
          year, make, model, lat, lng, first_seen_at, last_seen_at
        ) VALUES (
          '1FAHP3FN6BW100003', 'wrenchapart', 'belton', 'Wrench-A-Part - Belton', 'Belton', 'Texas', 'TX',
          2020, 'Ford', 'F-150', 31.05, -97.46, ${pubAt}, ${pubAt}
        )`;
      yield* sql`INSERT INTO inventory.crawl_publication(source, yard, day, started_at, digest, accepted, observed, committed_at)
        VALUES ('wrenchapart', 'belton', '2026-12-24'::date, ${pubAt - 500}, ${SHA_B}, 2, 2, ${pubAt})`;
      const afterPub = yield* run("production", "code-v2");

      expect(mem.counts().puts).toBe(9);
      expect(afterPub.landing.yards[0]?.vehicleCount).toBe(2);
    }).pipe(Effect.scoped, Effect.provide(PgliteClient.layer({}))),
  );
});

test("invalidates watermark and cached catalog immediately after real Yard OS publish and crushYardOsVehicle", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const clock = yield* TestClock.make();
      yield* clock.adjust(FIXED_NOW);
      yield* setupCatalogFixture;
      yield* createSearch;
      yield* addVehicleSpecFilters;
      yield* createDefaultCountReceipt;
      yield* createAuth;
      yield* createYardOs;

      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO auth."user" (id, name, email) VALUES ('u-admin', 'Admin', 'admin@junkyardindex.com')`;

      const admin: YardOsOperator = {
        userId: "u-admin",
        email: "admin@junkyardindex.com",
        name: "Admin",
        isAdmin: true,
      };

      const yard = yield* createYardProfile(admin, {
        slug: "circus-auto-parts",
        name: "Circus Auto Parts",
        serviceType: "self_service",
        address: "13900 S Halsted St",
        city: "Riverdale",
        state: "IL",
        postalCode: "60827",
        lat: 41.633,
        lng: -87.633,
        phone: "(708) 555-0142",
        websiteUrl: "https://circusparts.example",
        status: "active",
        sections: ["Import"],
      }).pipe(Effect.provideService(Clock.Clock, clock));

      const published = yield* publishYardOsVehicle(admin.userId, {
        yardId: yard.yardId,
        vin: "1HGCM82633A004352",
        year: 2012,
        make: "Honda",
        model: "Accord",
        trim: null,
        engine: "2.4L I4",
        transmission: null,
        driveType: null,
        bodyClass: "Sedan",
        color: "Silver",
        stockNumber: null,
        section: "Import",
        row: "12",
        space: null,
        conditionNotes: null,
        decodeSource: "vpic_live",
        clientIdempotencyKey: "yard-os-cache-repro-1",
        photos: [],
      }).pipe(Effect.provideService(Clock.Clock, clock));

      expect(published.livePublished).toBe(true);

      const mem = createMemoryStore();

      const beforeCrush = yield* readCachedSiteCatalog("production", mem.store, "code-v1").pipe(
        Effect.provideService(Clock.Clock, clock),
      );

      const wmBefore = yield* readSiteCatalogWatermark(FIXED_NOW);

      expect(beforeCrush.landing.yards.some((y) => y.source === "yard_os")).toBe(true);
      expect(beforeCrush.landing.yards.find((y) => y.source === "yard_os")?.vehicleCount).toBe(1);
      expect(mem.counts()).toEqual({ gets: 1, puts: 1 });

      const crushed = yield* crushYardOsVehicle(admin.userId, {
        yardId: yard.yardId,
        vehicleId: published.vehicle.id,
        reason: "crushed",
      }).pipe(Effect.provideService(Clock.Clock, clock));

      expect(crushed.status).toBe("crushed");

      const wmAfter = yield* readSiteCatalogWatermark(FIXED_NOW);

      expect(wmAfter).not.toBeNull();
      expect(wmAfter).not.toBe(wmBefore);

      const afterCrush = yield* readCachedSiteCatalog("production", mem.store, "code-v1").pipe(
        Effect.provideService(Clock.Clock, clock),
      );

      expect(mem.counts()).toEqual({ gets: 2, puts: 2 });
      expect(afterCrush.landing.yards.find((y) => y.source === "yard_os")).toBeUndefined();
    }).pipe(Effect.scoped, Effect.provide(PgliteClient.layer({}))),
  );
});

test("corrupt or wrong-key cached blobs and R2 errors fall back cleanly to live readSiteCatalog", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const clock = yield* TestClock.make();
      yield* clock.adjust(FIXED_NOW);
      yield* setupCatalogFixture;

      const mem = createMemoryStore();
      const expected = yield* readSiteCatalog.pipe(Effect.provideService(Clock.Clock, clock));

      yield* readCachedSiteCatalog("production", mem.store, "code-v1").pipe(
        Effect.provideService(Clock.Clock, clock),
      );

      const [key] = [...mem.objects.keys()];

      expect(key).toBeDefined();
      mem.objects.set(key ?? "", new Uint8Array([1, 2, 3, 4]));

      // Corrupt gzip -> falls back to live readSiteCatalog and overwrites with valid snapshot.
      const healed = yield* readCachedSiteCatalog("production", mem.store, "code-v1").pipe(
        Effect.provideService(Clock.Clock, clock),
      );

      expect(healed).toEqual(expected);
      expect(mem.counts().puts).toBe(2);

      // Wrong key in valid gzip envelope -> rejected and rebuilt.
      mem.objects.set(
        key ?? "",
        Uint8Array.from(gzipSync(JSON.stringify({ version: 1, key: "wrong", catalog: expected }))),
      );

      const rebuilt = yield* readCachedSiteCatalog("production", mem.store, "code-v1").pipe(
        Effect.provideService(Clock.Clock, clock),
      );

      expect(rebuilt).toEqual(expected);
      expect(mem.counts().puts).toBe(3);

      // Store HTTP errors -> returns live catalog without throwing.
      const failingStore: SiteCatalogCacheStore = {
        get: () => Effect.fail("http_403"),
        put: () => Effect.fail("http_500"),
      };

      const fallback = yield* readCachedSiteCatalog("production", failingStore, "code-v1").pipe(
        Effect.provideService(Clock.Clock, clock),
      );

      expect(fallback).toEqual(expected);
    }).pipe(Effect.scoped, Effect.provide(PgliteClient.layer({}))),
  );
});

test("logs structured one-line status for miss, stored, hit, bypass, and fallback without leaking secrets", async () => {
  const prevBypass = process.env.SITE_CATALOG_CACHE;

  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const clock = yield* TestClock.make();
        yield* clock.adjust(FIXED_NOW);
        yield* setupCatalogFixture;

        const logs = createLogCollector();
        const mem = createMemoryStore();

        const run = (store: SiteCatalogCacheStore) =>
          readCachedSiteCatalog("pr-1329", store, "code-v1").pipe(
            Effect.provideService(Clock.Clock, clock),
            Effect.provide(logs.layer),
          );

        // Cold read -> miss + stored
        yield* run(mem.store);
        expect(logs.lines.some((l) => l.includes("status=miss stage=pr-1329"))).toBe(true);
        expect(
          logs.lines.some((l) => l.includes("status=stored stage=pr-1329") && l.includes("bytes=")),
        ).toBe(true);

        // Warm read -> hit
        logs.lines.length = 0;
        yield* run(mem.store);
        expect(
          logs.lines.some((l) => l.includes("status=hit stage=pr-1329") && l.includes("bytes=")),
        ).toBe(true);

        // Bypass via env -> bypass
        logs.lines.length = 0;
        process.env.SITE_CATALOG_CACHE = "bypass";
        yield* run(mem.store);
        delete process.env.SITE_CATALOG_CACHE;
        expect(logs.lines.some((l) => l.includes("status=bypass stage=pr-1329 reason=env"))).toBe(
          true,
        );

        // HTTP failure on GET and PUT -> fallback with status codes
        logs.lines.length = 0;
        yield* run({
          get: () => Effect.fail("http_403"),
          put: () => Effect.fail("http_503"),
        });
        expect(
          logs.lines.some(
            (l) =>
              l.includes("status=fallback stage=pr-1329") && l.includes("op=get reason=http_403"),
          ),
        ).toBe(true);
        expect(
          logs.lines.some(
            (l) =>
              l.includes("status=fallback stage=pr-1329") && l.includes("op=put reason=http_503"),
          ),
        ).toBe(true);

        // Empty search_visibility -> fallback watermark_empty
        const sql = yield* SqlClient.SqlClient;
        yield* sql`DELETE FROM inventory.search_visibility`;
        logs.lines.length = 0;
        const mark = yield* readSiteCatalogWatermark(FIXED_NOW);

        expect(mark).toBeNull();
        // Verify fallback log on missing watermark by catching readSiteCatalog failure after fallback log.
        yield* Effect.result(run(mem.store));
        expect(
          logs.lines.some((l) =>
            l.includes("status=fallback stage=pr-1329 reason=watermark_empty"),
          ),
        ).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(PgliteClient.layer({}))),
    );
  } finally {
    if (prevBypass === undefined) delete process.env.SITE_CATALOG_CACHE;
    else process.env.SITE_CATALOG_CACHE = prevBypass;
  }
});

test("falls back promptly to live readSiteCatalog when the Cloudflare R2 token endpoint hangs", async () => {
  let tokenRequests = 0;

  const hungServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      tokenRequests += 1;

      return new Promise<Response>(() => {});
    },
  });

  const secretToken = "cf-secret-token-never-log-me";

  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const clock = yield* TestClock.make();
        yield* clock.adjust(FIXED_NOW);
        yield* setupCatalogFixture;

        const expected = yield* readSiteCatalog.pipe(Effect.provideService(Clock.Clock, clock));
        const logs = createLogCollector();

        const store = r2SiteCatalogStore(
          CF_ACCOUNT,
          "fixture-release-assets",
          150,
          fromApiToken({ apiToken: secretToken, apiBaseUrl: hungServer.url.origin }),
        );

        const started = Date.now();

        const result = yield* readCachedSiteCatalog("production", store, "code-v1").pipe(
          Effect.provideService(Clock.Clock, clock),
          Effect.provide(logs.layer),
        );

        const elapsedMs = Date.now() - started;

        expect(result).toEqual(expected);
        expect(tokenRequests).toBe(1);
        expect(elapsedMs).toBeLessThan(2_000);
        expect(
          logs.lines.some(
            (l) =>
              l.includes("status=fallback stage=production") &&
              l.includes("op=get reason=session_timeout"),
          ),
        ).toBe(true);
        expect(
          logs.lines.some(
            (l) =>
              l.includes("status=fallback stage=production") &&
              l.includes("op=put reason=session_timeout"),
          ),
        ).toBe(true);
        expect(logs.lines.join("\n")).not.toContain(secretToken);
      }).pipe(Effect.scoped, Effect.provide(PgliteClient.layer({}))),
    );
  } finally {
    await hungServer.stop(true);
  }
});

test("computeSiteCatalogCodeHash changes when an imported shaper dependency changes", () => {
  const baseDir = resolve(import.meta.dirname, "../../../..");
  const dir = mkdtempSync(join(baseDir, ".site-catalog-hash-test-"));

  try {
    const dep = join(dir, "dep.ts");
    const entry = join(dir, "entry.ts");
    writeFileSync(dep, "export const v = 1;\n");
    writeFileSync(entry, 'import { v } from "./dep.ts";\nexport const out = v;\n');

    const h1 = computeSiteCatalogCodeHash([entry]);
    const h2 = computeSiteCatalogCodeHash([entry]);

    expect(h1).toBe(h2);

    writeFileSync(dep, "export const v = 2;\n");
    const h3 = computeSiteCatalogCodeHash([entry]);

    expect(h3).not.toBe(h1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
