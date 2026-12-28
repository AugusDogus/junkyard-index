import { PgliteClient } from "@effect/sql-pglite";
import { Stage } from "alchemy/Stage";
import { expect, test } from "bun:test";
import { Clock, ConfigProvider, Deferred, Effect, Exit, Fiber, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { memoizeSiteEnvironment } from "./alchemy.site.ts";
import { addMakeBoard, addMakeCatalog, createCarCatalog } from "./src/migrations/car-catalog.ts";
import { createCrawlerPublication } from "./src/migrations/crawler-publication.ts";
import {
  addChainPages,
  addLegacyInventoryPaths,
  addRegionPages,
  createDirectorySitemaps,
} from "./src/migrations/directory-sitemap.ts";
import { createInventory } from "./src/migrations/inventory.ts";
import { addModelCatalog } from "./src/migrations/model-catalog.ts";
import { createModelDocuments } from "./src/migrations/model-documents.ts";
import { createNativeYardDirectory } from "./src/migrations/native-yard-directory.ts";
import { addPublicationClock } from "./src/migrations/publication-clock.ts";
import { createSearchVisibility } from "./src/migrations/search-visibility.ts";
import { createSourceCensus } from "./src/migrations/source-census.ts";
import { createSourcePause } from "./src/migrations/source-pause.ts";
import { createYardPageContexts } from "./src/migrations/yard-page-context.ts";
import { readSiteCatalog } from "./src/site-catalog.ts";

class CatalogReadFailed extends Schema.TaggedError<CatalogReadFailed>()("CatalogReadFailed", {
  attempt: Schema.Number,
}) {}

const baseConfig = {
  PG_ORIGIN_HOST: "origin.example.internal",
  PG_ORIGIN_DATABASE: "postgres",
  PG_ORIGIN_USER: "postgres.prod",
};

const runWithConfig = <A, E, R>(
  effect: Effect.Effect<A, E, R | Stage>,
  stage: string,
  overrides: Record<string, string> = {},
) =>
  effect.pipe(
    Effect.provideService(Stage, stage),
    Effect.provide(
      ConfigProvider.layer(ConfigProvider.fromUnknown({ ...baseConfig, ...overrides })),
    ),
  );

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

test("memoizeSiteEnvironment shares one in-flight read across concurrent callers and subsequent passes", async () => {
  let reads = 0;
  const started = Deferred.makeUnsafe<void>();
  const release = Deferred.makeUnsafe<void>();

  const memoized = memoizeSiteEnvironment(
    Effect.gen(function* () {
      const attempt = ++reads;
      yield* Deferred.succeed(started, undefined);
      yield* Deferred.await(release);

      return {
        LANDING_CATALOG_SHA256: `sha-${attempt}`,
        CARS_MAKE_BOARD: JSON.stringify({ attempt }),
      };
    }),
  );

  // Two separate concurrent evaluations mirroring Dashboard and Marketing in alchemy.parallel.ts.
  const dashboardRun = Effect.runPromise(runWithConfig(memoized, "production"));
  await Effect.runPromise(Deferred.await(started));
  const marketingRun = Effect.runPromise(runWithConfig(memoized, "production"));
  await Bun.sleep(10);

  expect(reads).toBe(1);

  await Effect.runPromise(Deferred.succeed(release, undefined));
  const [dashboardEnv, marketingEnv] = await Promise.all([dashboardRun, marketingRun]);

  expect(reads).toBe(1);
  expect(dashboardEnv).toBe(marketingEnv);
  expect(dashboardEnv).toEqual({
    LANDING_CATALOG_SHA256: "sha-1",
    CARS_MAKE_BOARD: JSON.stringify({ attempt: 1 }),
  });

  // Subsequent evaluation in the same process (e.g. Apply after Plan) reuses the resolved value.
  const applyEnv = await Effect.runPromise(runWithConfig(memoized, "production"));

  expect(reads).toBe(1);
  expect(applyEnv).toBe(dashboardEnv);
});

test("memoizeSiteEnvironment isolates cache entries across DB target, stage, and telemetry config", async () => {
  let reads = 0;

  const memoized = memoizeSiteEnvironment(
    Effect.sync(() => {
      const attempt = ++reads;

      return { attempt };
    }),
  );

  const prod = await Effect.runPromise(runWithConfig(memoized, "production"));
  const previewStage = await Effect.runPromise(runWithConfig(memoized, "pr-123"));

  const otherHost = await Effect.runPromise(
    runWithConfig(memoized, "production", { PG_ORIGIN_HOST: "other.example.internal" }),
  );

  const otherDb = await Effect.runPromise(
    runWithConfig(memoized, "production", { PG_ORIGIN_DATABASE: "preview_db" }),
  );

  const otherUser = await Effect.runPromise(
    runWithConfig(memoized, "production", { PG_ORIGIN_USER: "postgres.preview" }),
  );

  const withTelemetry = await Effect.runPromise(
    runWithConfig(memoized, "production", {
      JUNKYARD_TELEMETRY_ENABLED: "true",
      JUNKYARD_TELEMETRY_RELEASE: "abc123456",
      JUNKYARD_PRODUCTION_POSTHOG_TOKEN: "phc_1234567890abcdefghij",
      JUNKYARD_PRODUCTION_POSTHOG_HOST: "https://us.i.posthog.com",
    }),
  );

  const bypassCache = await Effect.runPromise(
    runWithConfig(memoized, "production", { SITE_CATALOG_CACHE: "bypass" }),
  );

  expect(reads).toBe(7);
  expect(
    new Set([prod, previewStage, otherHost, otherDb, otherUser, withTelemetry, bypassCache]).size,
  ).toBe(7);

  // Re-reading an existing key hits its isolated entry without incrementing reads.
  const previewAgain = await Effect.runPromise(runWithConfig(memoized, "pr-123"));

  expect(reads).toBe(7);
  expect(previewAgain).toBe(previewStage);
});

test("memoizeSiteEnvironment evicts failed attempts so concurrent waiters fail and retries re-run", async () => {
  let reads = 0;
  const started = Deferred.makeUnsafe<void>();
  const release = Deferred.makeUnsafe<void>();

  const memoized = memoizeSiteEnvironment(
    Effect.gen(function* () {
      const attempt = ++reads;

      if (attempt === 1) {
        yield* Deferred.succeed(started, undefined);
        yield* Deferred.await(release);

        return yield* new CatalogReadFailed({ attempt });
      }

      if (attempt === 2) {
        return yield* Effect.die(new Error("transient origin disconnect"));
      }

      return { attempt };
    }),
  );

  // Typed failure shared across two concurrent callers evicts the cache entry.
  const [firstExit, secondExit] = await Effect.runPromise(
    Effect.gen(function* () {
      const first = yield* Effect.forkChild(Effect.exit(runWithConfig(memoized, "production")));
      yield* Deferred.await(started);
      const second = yield* Effect.forkChild(Effect.exit(runWithConfig(memoized, "production")));
      yield* Effect.promise(() => Bun.sleep(10));
      yield* Deferred.succeed(release, undefined);

      return [yield* Fiber.join(first), yield* Fiber.join(second)] as const;
    }),
  );

  expect(reads).toBe(1);
  expect(Exit.isFailure(firstExit)).toBe(true);
  expect(Exit.isFailure(secondExit)).toBe(true);

  // Defect failure also evicts the cache entry.
  const defectExit = await Effect.runPromise(Effect.exit(runWithConfig(memoized, "production")));

  expect(reads).toBe(2);
  expect(Exit.isFailure(defectExit)).toBe(true);

  // Subsequent retry runs fresh, succeeds, and caches the result.
  const recovered = await Effect.runPromise(runWithConfig(memoized, "production"));
  const cached = await Effect.runPromise(runWithConfig(memoized, "production"));

  expect(reads).toBe(3);
  expect(recovered).toEqual({ attempt: 3 });
  expect(cached).toBe(recovered);
});

test("memoizeSiteEnvironment returns identical readSiteCatalog output as an unmemoized read", async () => {
  const fixedNow = 1_797_830_000_000;

  await Effect.runPromise(
    Effect.gen(function* () {
      const clock = yield* TestClock.make();
      yield* clock.adjust(fixedNow);
      yield* setupCatalogSchema;
      const sql = yield* SqlClient.SqlClient;
      const sha = "a".repeat(64);

      const taxonomy = JSON.stringify([
        { key: "ford", name: "Ford", slug: "ford", models: [{ name: "F-150", slug: "f-150" }] },
      ]);

      yield* sql`INSERT INTO inventory.search_visibility VALUES(true, ${fixedNow}, '[]', ${JSON.stringify([{ source: "wrenchapart", publishedAt: fixedNow }])})`;
      yield* sql`INSERT INTO inventory.directory_sitemap(kind, entries, projection_sequence, captured_at, capture_sha256, chain_pages, region_pages)
        VALUES ('chains', '[]', 1, ${fixedNow}, ${sha}, '[]', NULL),
          ('hubs', '[]', 1, ${fixedNow}, ${sha}, NULL, '{"regions":[],"current":0,"latest":null,"stale":null}')`;
      yield* sql`INSERT INTO inventory.car_sitemap(singleton, paths, captured_at, projection_sequence, capture_sha256, make_board, make_catalog)
        VALUES (true, '{}', ${fixedNow}, 0, ${sha}, '[]', '{"history":[],"routes":{"live":[],"retired":{}},"pages":[]}')`;
      yield* sql`INSERT INTO inventory.model_publication(singleton, captured_at, page_count, routes)
        VALUES (true, ${fixedNow}, 1, '{"live":[],"retired":{}}')`;
      yield* sql`INSERT INTO inventory.yard(source, code, name, city, state, lat, lng, updated_at) VALUES
        ('wrenchapart', 'belton', 'Wrench-A-Part - Belton', 'Belton', 'TX', 31.05, -97.46, ${fixedNow})`;
      yield* sql`INSERT INTO inventory.crawl_publication(source, yard, day, started_at, digest, accepted, observed, committed_at)
        VALUES ('wrenchapart', 'belton', '2026-12-21'::date, ${fixedNow - 1000}, ${sha}, 1, 1, ${fixedNow})`;
      yield* sql`INSERT INTO inventory.yard_page_publication(singleton, context_sha256, facts_sha256, captured_at, pages, taxonomy)
        VALUES(true, ${sha}, ${sha}, ${fixedNow}, 1, ${taxonomy}::jsonb)`;
      yield* sql`INSERT INTO inventory.native_yard_directory(singleton, inputs, committed_at, taxonomy, catalog)
        VALUES(true, '[]'::jsonb, ${fixedNow}, ${taxonomy}::jsonb, '{"hubs":[],"makes":[],"chains":[],"legacyPypPaths":[]}'::jsonb)`;
      yield* sql`INSERT INTO inventory.vehicle(
          vin, source, location_code, location_name, location_city, state, state_abbr,
          year, make, model, lat, lng, first_seen_at, last_seen_at
        ) VALUES
          ('1FAHP3FN6BW100001', 'wrenchapart', 'belton', 'Wrench-A-Part - Belton', 'Belton', 'Texas', 'TX',
           2018, 'Ford', 'F-150', 31.05, -97.46, ${fixedNow}, ${fixedNow})`;

      const readWithClock = readSiteCatalog.pipe(Effect.provideService(Clock.Clock, clock));
      const unmemoized = yield* readWithClock;
      let reads = 0;

      const memoized = memoizeSiteEnvironment(
        Effect.gen(function* () {
          reads += 1;

          return yield* readWithClock;
        }),
      );

      const [dashboardCatalog, marketingCatalog] = yield* Effect.all(
        [runWithConfig(memoized, "production"), runWithConfig(memoized, "production")],
        { concurrency: "unbounded" },
      );

      expect(reads).toBe(1);
      expect(dashboardCatalog).toBe(marketingCatalog);
      expect(dashboardCatalog).toEqual(unmemoized);
    }).pipe(Effect.scoped, Effect.provide(PgliteClient.layer({}))),
  );
});
