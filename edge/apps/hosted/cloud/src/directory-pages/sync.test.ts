import { PgliteClient } from "@effect/sql-pglite";
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { activeIngestionSources } from "@junkyard-index/inventory/source";
import { DAY_MS } from "@junkyard-index/inventory/yard-freshness";
import { createCrawlerPublication } from "../migrations/crawler-publication.ts";
import {
  addLegacyInventoryPaths,
  createDirectorySitemaps,
} from "../migrations/directory-sitemap.ts";
import { createInventory } from "../migrations/inventory.ts";
import { createNativeYardDirectory } from "../migrations/native-yard-directory.ts";
import { addPublicationClock } from "../migrations/publication-clock.ts";
import { createSearchVisibility } from "../migrations/search-visibility.ts";
import { createSourceCensus } from "../migrations/source-census.ts";
import { createYardPageContexts } from "../migrations/yard-page-context.ts";
import {
  DIRECTORY_HUB_KEY,
  DIRECTORY_MANIFEST_KEY,
  directoryStateKey,
  parseDirectoryHubSnapshot,
  parseDirectoryManifest,
  parseDirectoryStateSnapshot,
  type DirectoryBucket,
} from "./store.ts";
import {
  DIRECTORY_PERIODIC_SYNC_INTERVAL_MS,
  shouldRunPeriodicDirectorySync,
  syncDirectoryPagesToR2,
  syncDirectoryPagesFailOpen,
} from "./sync.ts";

const setupDb = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE effect_sql_migrations (migration_id integer PRIMARY KEY)`;
  yield* sql`INSERT INTO effect_sql_migrations(migration_id) SELECT generate_series(1, 37)`;
  yield* createInventory;
  yield* createDirectorySitemaps;
  yield* addLegacyInventoryPaths;
  yield* createCrawlerPublication;
  yield* addPublicationClock;
  yield* createYardPageContexts;
  yield* createSearchVisibility;
  yield* createSourceCensus;
  yield* createNativeYardDirectory;
});

function createMemoryBucket() {
  const objects = new Map<string, string>();
  const putKeys: string[] = [];
  const deletedKeys: string[] = [];

  const bucket: DirectoryBucket = {
    get: (key) =>
      Effect.sync(() => {
        const value = objects.get(key);

        return value === undefined ? null : { text: () => Effect.succeed(value) };
      }),
    put: (key, value) =>
      Effect.sync(() => {
        objects.set(key, value);
        putKeys.push(key);
      }),
    delete: (keys) =>
      Effect.sync(() => {
        const list = Array.isArray(keys) ? keys : [keys];

        for (const key of list) {
          objects.delete(key);
          deletedKeys.push(key);
        }
      }),
  };

  return {
    bucket,
    objects,
    putKeys,
    deletedKeys,
    resetMetrics: () => {
      putKeys.length = 0;
      deletedKeys.length = 0;
    },
  };
}

function seedPublications(nowMs: number, overrides: ReadonlyMap<string, number> = new Map()) {
  return activeIngestionSources.map((source) => ({
    source,
    publishedAt: overrides.get(source) ?? nowMs - 60 * 60 * 1000,
  }));
}

describe("syncDirectoryPagesToR2", () => {
  test("writes only changed keys and performs 0 R2 PUTs when content is unchanged", async () => {
    const t0 = Date.UTC(2027, 0, 15, 12, 0, 0);
    const mem = createMemoryBucket();

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* setupDb;
        const sql = yield* SqlClient.SqlClient;
        const sha = "a".repeat(64);

        yield* sql`INSERT INTO inventory.search_visibility(singleton, captured_at, owner_hidden, publications)
          VALUES(true, ${t0 - 1000}, '[]'::jsonb, ${JSON.stringify(seedPublications(t0))}::jsonb)`;

        yield* sql`INSERT INTO inventory.yard(source, code, name, city, state, lat, lng, updated_at) VALUES
          ('wrenchapart', 'belton', 'Wrench-A-Part Belton', 'Belton', 'TX', 31.05, -97.46, ${t0 - 1000}),
          ('speedys', 'main', 'Speedys Dayton', 'Dayton', 'OH', 39.75, -84.19, ${t0 - 1000})`;

        yield* sql`INSERT INTO inventory.crawl_publication(source, yard, day, started_at, digest, accepted, observed, committed_at) VALUES
          ('wrenchapart', 'belton', '2027-01-15'::date, ${t0 - 5000}, ${sha}, 1, 1, ${t0 - 1000}),
          ('speedys', 'main', '2027-01-15'::date, ${t0 - 5000}, ${sha}, 1, 1, ${t0 - 1000})`;

        yield* sql`INSERT INTO inventory.vehicle(
            vin, source, location_code, location_name, location_city, state, state_abbr,
            year, make, model, lat, lng, first_seen_at, last_seen_at
          ) VALUES
            ('1FAHP3FN6BW100001', 'wrenchapart', 'belton', 'Wrench-A-Part Belton', 'Belton', 'Texas', 'TX',
             2018, 'Ford', 'F-150', 31.05, -97.46, ${t0 - 1000}, ${t0 - 1000}),
            ('1FAHP3FN6BW100002', 'speedys', 'main', 'Speedys Dayton', 'Dayton', 'Ohio', 'OH',
             2019, 'Honda', 'Civic', 39.75, -84.19, ${t0 - 1000}, ${t0 - 1000})`;

        // Initial sync writes hub + texas + ohio + manifest.
        const first = yield* syncDirectoryPagesToR2(mem.bucket, t0);
        expect(first.writtenKeys.sort()).toEqual([
          DIRECTORY_HUB_KEY,
          directoryStateKey("ohio"),
          directoryStateKey("texas"),
        ]);
        expect(first.skippedCount).toBe(0);
        expect(mem.putKeys).toContain(DIRECTORY_MANIFEST_KEY);

        const manifest = parseDirectoryManifest(mem.objects.get(DIRECTORY_MANIFEST_KEY) ?? "");
        expect(manifest?.generatedAt).toBe(t0);

        const hub = parseDirectoryHubSnapshot(mem.objects.get(DIRECTORY_HUB_KEY) ?? "");
        expect(hub?.generatedAt).toBe(t0);
        expect(hub?.pages.regions.map((r) => r.slug).sort()).toEqual(["ohio", "texas"]);

        const tx = parseDirectoryStateSnapshot(mem.objects.get(directoryStateKey("texas")) ?? "");
        expect(tx?.generatedAt).toBe(t0);
        expect(tx?.region.yards).toHaveLength(1);

        // Repeat sync 10 minutes later with unchanged DB -> ZERO R2 writes!
        mem.resetMetrics();
        const second = yield* syncDirectoryPagesToR2(mem.bucket, t0 + 10 * 60 * 1000);
        expect(second.writtenKeys).toEqual([]);
        expect(second.skippedCount).toBe(3);
        expect(mem.putKeys).toEqual([]);
      }).pipe(Effect.provide(PgliteClient.layer({}))),
    );
  });

  test("advancing clock past 14d (self-service) and 30d (full-service) updates affected states without a publish while unchanged states do 0 R2 writes", async () => {
    const t0 = Date.UTC(2027, 1, 1, 12, 0, 0);
    const t13h23 = t0 + 13 * DAY_MS + 23 * 3_600_000;
    const t14h01 = t0 + 14 * DAY_MS + 1 * 3_600_000;
    const t29h23 = t0 + 29 * DAY_MS + 23 * 3_600_000;
    const t30h01 = t0 + 30 * DAY_MS + 1 * 3_600_000;
    const mem = createMemoryBucket();

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* setupDb;
        const sql = yield* SqlClient.SqlClient;
        const sha = "b".repeat(64);

        // Keep all other sources fresh at each timestamp so the 20% outage guard never activates.
        yield* sql`INSERT INTO inventory.search_visibility(singleton, captured_at, owner_hidden, publications)
          VALUES(true, ${t0 - 1000}, '[]'::jsonb, ${JSON.stringify(seedPublications(t0))}::jsonb)`;

        // Texas has 2 self-service yards: belton stays fresh, lubbock never publishes after t0 (14d hide).
        // Ohio has 1 self-service yard that stays fresh (unchanged state!).
        // New York has 2 yards: empire (self-service, stays fresh) and alsauto (full-service, never publishes after t0 -> 30d hide!).
        yield* sql`INSERT INTO inventory.yard(source, code, name, city, state, lat, lng, updated_at) VALUES
          ('wrenchapart', 'belton', 'Wrench-A-Part Belton', 'Belton', 'TX', 31.05, -97.46, ${t0}),
          ('wrenchapart', 'lubbock', 'Wrench-A-Part Lubbock', 'Lubbock', 'TX', 33.58, -101.85, ${t0}),
          ('speedys', 'main', 'Speedys Dayton', 'Dayton', 'OH', 39.75, -84.19, ${t0}),
          ('picknpullsa', 'buffalo', 'Empire Self-Serve', 'Buffalo', 'NY', 42.88, -78.87, ${t0}),
          ('alsauto', 'main', 'Als Auto Parts', 'Albany', 'NY', 42.65, -73.75, ${t0})`;

        yield* sql`INSERT INTO inventory.crawl_publication(source, yard, day, started_at, digest, accepted, observed, committed_at) VALUES
          ('wrenchapart', 'belton', '2027-02-01'::date, ${t0 - 1000}, ${sha}, 1, 1, ${t0}),
          ('wrenchapart', 'lubbock', '2027-02-01'::date, ${t0 - 1000}, ${sha}, 1, 1, ${t0}),
          ('speedys', 'main', '2027-02-01'::date, ${t0 - 1000}, ${sha}, 1, 1, ${t0}),
          ('picknpullsa', 'buffalo', '2027-02-01'::date, ${t0 - 1000}, ${sha}, 1, 1, ${t0}),
          ('alsauto', 'main', '2027-02-01'::date, ${t0 - 1000}, ${sha}, 1, 1, ${t0})`;

        yield* sql`INSERT INTO inventory.vehicle(
            vin, source, location_code, location_name, location_city, state, state_abbr,
            year, make, model, lat, lng, first_seen_at, last_seen_at
          ) VALUES
            ('1FAHP3FN6BW200001', 'wrenchapart', 'belton', 'Wrench-A-Part Belton', 'Belton', 'Texas', 'TX',
             2018, 'Ford', 'F-150', 31.05, -97.46, ${t0}, ${t0}),
            ('1FAHP3FN6BW200002', 'wrenchapart', 'lubbock', 'Wrench-A-Part Lubbock', 'Lubbock', 'Texas', 'TX',
             2018, 'Ford', 'Focus', 33.58, -101.85, ${t0}, ${t0}),
            ('1FAHP3FN6BW200003', 'speedys', 'main', 'Speedys Dayton', 'Dayton', 'Ohio', 'OH',
             2019, 'Honda', 'Civic', 39.75, -84.19, ${t0}, ${t0}),
            ('1FAHP3FN6BW200004', 'picknpullsa', 'buffalo', 'Empire Self-Serve', 'Buffalo', 'New York', 'NY',
             2020, 'Toyota', 'Camry', 42.88, -78.87, ${t0}, ${t0}),
            ('1FAHP3FN6BW200005', 'alsauto', 'main', 'Als Auto Parts', 'Albany', 'New York', 'NY',
             2017, 'Subaru', 'Outback', 42.65, -73.75, ${t0}, ${t0})`;

        // Baseline sync at t0: all 5 yards visible across TX (2), NY (2), OH (1).
        yield* syncDirectoryPagesToR2(mem.bucket, t0);
        expect(
          parseDirectoryStateSnapshot(mem.objects.get(directoryStateKey("texas")) ?? "")?.region
            .yards,
        ).toHaveLength(2);
        expect(
          parseDirectoryStateSnapshot(mem.objects.get(directoryStateKey("new-york")) ?? "")?.region
            .yards,
        ).toHaveLength(2);

        // Bring unrelated sources + belton + speedys + picknpullsa up to 13d23h,
        // while wrenchapart:lubbock (self-service) and alsauto:main (full-service) never publish after t0.
        const recentAt13 = t13h23 - 60 * 60 * 1000;
        const pubOverrides13 = new Map<string, number>([["alsauto", t0]]);

        yield* sql`UPDATE inventory.search_visibility SET captured_at = ${recentAt13},
          publications = ${JSON.stringify(seedPublications(t13h23, pubOverrides13))}::jsonb WHERE singleton`;

        yield* sql`UPDATE inventory.yard SET updated_at = ${recentAt13}
          WHERE (source, code) IN (('wrenchapart', 'belton'), ('speedys', 'main'), ('picknpullsa', 'buffalo'))`;
        yield* sql`INSERT INTO inventory.crawl_publication(source, yard, day, started_at, digest, accepted, observed, committed_at) VALUES
          ('wrenchapart', 'belton', '2027-02-15'::date, ${recentAt13 - 1000}, ${sha}, 1, 1, ${recentAt13}),
          ('speedys', 'main', '2027-02-15'::date, ${recentAt13 - 1000}, ${sha}, 1, 1, ${recentAt13}),
          ('picknpullsa', 'buffalo', '2027-02-15'::date, ${recentAt13 - 1000}, ${sha}, 1, 1, ${recentAt13})`;

        // Sync at 13d23h: lubbock is still visible (13d23h < 14d) with stale label.
        yield* syncDirectoryPagesToR2(mem.bucket, t13h23);
        expect(
          parseDirectoryStateSnapshot(mem.objects.get(directoryStateKey("texas")) ?? "")?.region
            .yards,
        ).toHaveLength(2);

        // Advance ONLY the clock by 2 hours to 14d01h (zero publishes!):
        // ONLY Texas + hub + manifest update to hide lubbock; Ohio and New York do 0 R2 writes!
        mem.resetMetrics();
        const at14 = yield* syncDirectoryPagesToR2(mem.bucket, t14h01);

        expect(at14.writtenKeys.sort()).toEqual([DIRECTORY_HUB_KEY, directoryStateKey("texas")]);
        expect(mem.putKeys.sort()).toEqual([
          DIRECTORY_HUB_KEY,
          DIRECTORY_MANIFEST_KEY,
          directoryStateKey("texas"),
        ]);
        expect(mem.putKeys).not.toContain(directoryStateKey("ohio"));
        expect(mem.putKeys).not.toContain(directoryStateKey("new-york"));

        const txAt14 = parseDirectoryStateSnapshot(
          mem.objects.get(directoryStateKey("texas")) ?? "",
        );

        expect(txAt14?.region.yards.map((y) => y.name)).toEqual(["Wrench-A-Part Belton"]);

        // At 14d01h: alsauto (full-service, 14d < 30d) is still visible in New York with stale label.
        const nyAt14 = parseDirectoryStateSnapshot(
          mem.objects.get(directoryStateKey("new-york")) ?? "",
        );

        expect(nyAt14?.region.yards).toHaveLength(2);
        expect(nyAt14?.region.yards.find((y) => y.name.includes("Als Auto"))?.checkedLabel).toBe(
          "Last checked Feb 1",
        );

        // Now test the 30d full-service boundary: sync at 29d23h, then advance ONLY the clock to 30d01h.
        const recentAt29 = t29h23 - 60 * 60 * 1000;

        yield* sql`UPDATE inventory.search_visibility SET captured_at = ${recentAt29},
          publications = ${JSON.stringify(seedPublications(t29h23, new Map([["alsauto", t0]])))}::jsonb WHERE singleton`;

        yield* sql`UPDATE inventory.yard SET updated_at = ${recentAt29}
          WHERE (source, code) IN (('wrenchapart', 'belton'), ('speedys', 'main'), ('picknpullsa', 'buffalo'))`;
        yield* sql`INSERT INTO inventory.crawl_publication(source, yard, day, started_at, digest, accepted, observed, committed_at) VALUES
          ('wrenchapart', 'belton', '2027-03-03'::date, ${recentAt29 - 1000}, ${sha}, 1, 1, ${recentAt29}),
          ('speedys', 'main', '2027-03-03'::date, ${recentAt29 - 1000}, ${sha}, 1, 1, ${recentAt29}),
          ('picknpullsa', 'buffalo', '2027-03-03'::date, ${recentAt29 - 1000}, ${sha}, 1, 1, ${recentAt29})`;

        // Sync at 29d23h: alsauto is still visible (29d23h < 30d).
        yield* syncDirectoryPagesToR2(mem.bucket, t29h23);
        expect(
          parseDirectoryStateSnapshot(mem.objects.get(directoryStateKey("new-york")) ?? "")?.region
            .yards,
        ).toHaveLength(2);

        // Advance ONLY the clock by 2 hours to 30d01h (zero publishes!):
        // ONLY New York + hub + manifest update to hide alsauto; Texas and Ohio do 0 R2 writes!
        mem.resetMetrics();
        const at30 = yield* syncDirectoryPagesToR2(mem.bucket, t30h01);

        expect(at30.writtenKeys.sort()).toEqual([DIRECTORY_HUB_KEY, directoryStateKey("new-york")]);
        expect(mem.putKeys.sort()).toEqual([
          DIRECTORY_HUB_KEY,
          DIRECTORY_MANIFEST_KEY,
          directoryStateKey("new-york"),
        ]);
        expect(mem.putKeys).not.toContain(directoryStateKey("texas"));
        expect(mem.putKeys).not.toContain(directoryStateKey("ohio"));

        const nyAt30 = parseDirectoryStateSnapshot(
          mem.objects.get(directoryStateKey("new-york")) ?? "",
        );

        expect(nyAt30?.region.yards.map((y) => y.name)).toEqual(["Empire Self-Serve"]);
      }).pipe(Effect.provide(PgliteClient.layer({}))),
    );
  });

  test("fail-open wrapper logs warning and never throws when R2 fails", async () => {
    const t0 = Date.UTC(2027, 0, 15, 12, 0, 0);

    const brokenBucket: DirectoryBucket = {
      get: () => Effect.fail(new Error("R2 down")),
      put: () => Effect.fail(new Error("R2 write failed")),
    };

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* setupDb;
        const sql = yield* SqlClient.SqlClient;
        const sha = "c".repeat(64);

        yield* sql`INSERT INTO inventory.search_visibility(singleton, captured_at, owner_hidden, publications)
          VALUES(true, ${t0 - 1000}, '[]'::jsonb, ${JSON.stringify(seedPublications(t0))}::jsonb)`;
        yield* sql`INSERT INTO inventory.yard(source, code, name, city, state, lat, lng, updated_at) VALUES
          ('speedys', 'main', 'Speedys Dayton', 'Dayton', 'OH', 39.75, -84.19, ${t0 - 1000})`;
        yield* sql`INSERT INTO inventory.crawl_publication(source, yard, day, started_at, digest, accepted, observed, committed_at) VALUES
          ('speedys', 'main', '2027-01-15'::date, ${t0 - 5000}, ${sha}, 1, 1, ${t0 - 1000})`;
        yield* sql`INSERT INTO inventory.vehicle(
            vin, source, location_code, location_name, location_city, state, state_abbr,
            year, make, model, lat, lng, first_seen_at, last_seen_at
          ) VALUES
            ('1FAHP3FN6BW300001', 'speedys', 'main', 'Speedys Dayton', 'Dayton', 'Ohio', 'OH',
             2019, 'Honda', 'Civic', 39.75, -84.19, ${t0 - 1000}, ${t0 - 1000})`;

        const result = yield* syncDirectoryPagesFailOpen(brokenBucket, t0);
        expect(result).toBeNull();
      }).pipe(Effect.provide(PgliteClient.layer({}))),
    );
  });

  test("shouldRunPeriodicDirectorySync enforces bounded hourly cadence across warm and cold isolates", () => {
    const topOfHour = Date.UTC(2027, 0, 15, 12, 0, 0);

    // Cold isolate (lastCheckedAt = null): runs only in top-of-hour 5-minute window.
    expect(shouldRunPeriodicDirectorySync({ nowMs: topOfHour, lastCheckedAt: null })).toBe(true);
    expect(
      shouldRunPeriodicDirectorySync({ nowMs: topOfHour + 4 * 60_000, lastCheckedAt: null }),
    ).toBe(true);
    expect(
      shouldRunPeriodicDirectorySync({ nowMs: topOfHour + 5 * 60_000, lastCheckedAt: null }),
    ).toBe(false);
    expect(
      shouldRunPeriodicDirectorySync({ nowMs: topOfHour + 35 * 60_000, lastCheckedAt: null }),
    ).toBe(false);

    // Warm isolate: skips until at least 1 hour has elapsed since lastCheckedAt.
    expect(
      shouldRunPeriodicDirectorySync({
        nowMs: topOfHour + 59 * 60_000,
        lastCheckedAt: topOfHour,
      }),
    ).toBe(false);
    expect(
      shouldRunPeriodicDirectorySync({
        nowMs: topOfHour + DIRECTORY_PERIODIC_SYNC_INTERVAL_MS,
        lastCheckedAt: topOfHour,
      }),
    ).toBe(true);
  });
});
