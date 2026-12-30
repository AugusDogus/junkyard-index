import { PgliteClient } from "@effect/sql-pglite";
import { YardContext } from "@junkyard-index/inventory/yard-context";
import { createYardPoints } from "@junkyard-index/search/yard-point";
import { Clock, Effect, ManagedRuntime } from "effect";
import { TestClock } from "effect/testing";
import { SqlClient } from "effect/sql";
import { addMakeBoard, addMakeCatalog, createCarCatalog } from "../migrations/car-catalog.ts";
import { addModelCatalog } from "../migrations/model-catalog.ts";
import { createModelDocuments } from "../migrations/model-documents.ts";
import { createAcceptedCensusBaseline } from "../migrations/accepted-census-baseline.ts";
import { createCrawlerPublication } from "../migrations/crawler-publication.ts";
import {
  addLegacyInventoryPaths,
  createDirectorySitemaps,
} from "../migrations/directory-sitemap.ts";
import { createInventory } from "../migrations/inventory.ts";
import { createNativeYardDirectory } from "../migrations/native-yard-directory.ts";
import { addPublicationClock } from "../migrations/publication-clock.ts";
import { createSearch } from "../migrations/search.ts";
import { addVehicleSpecFilters } from "../migrations/search-vehicle-specs.ts";
import { createSearchVisibility } from "../migrations/search-visibility.ts";
import { createAuth } from "../migrations/auth.ts";
import { createBountyBoard } from "../migrations/bounty-board.ts";
import { createSourceCensus } from "../migrations/source-census.ts";
import { createSourcePause } from "../migrations/source-pause.ts";
import { createYardPageContexts } from "../migrations/yard-page-context.ts";
import { createYardPathRedirect } from "../migrations/yard-path-redirect.ts";

export const DAY = 86_400_000;
export const t0 = 1_798_000_000_000;

const taxonomy = [
  { name: "Ford", slug: "ford", key: "FORD", models: [{ name: "F-150", slug: "f-150" }] },
  { name: "Honda", slug: "honda", key: "HONDA", models: [{ name: "Civic", slug: "civic" }] },
];

const createSchema = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE effect_sql_migrations (migration_id integer PRIMARY KEY)`;
  yield* sql`INSERT INTO effect_sql_migrations(migration_id) SELECT generate_series(1, 37)`;
  yield* createInventory;
  yield* createDirectorySitemaps;
  yield* createCarCatalog;
  yield* addMakeBoard;
  yield* addMakeCatalog;
  yield* addModelCatalog;
  yield* createModelDocuments;
  yield* addLegacyInventoryPaths;
  yield* createCrawlerPublication;
  yield* addPublicationClock;
  yield* createSearchVisibility;
  yield* createSourceCensus;
  yield* createYardPageContexts;
  yield* createNativeYardDirectory;
  yield* createYardPathRedirect;
  yield* createSearch;
  yield* addVehicleSpecFilters;
  yield* createYardPoints;
  yield* createAcceptedCensusBaseline;
  yield* createSourcePause;
  yield* createAuth;
  yield* createBountyBoard;
});

/** An empty, bootstrapped directory at `t0`. */
const reset = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* TestClock.setTime(t0);
  yield* sql`TRUNCATE inventory.vehicle, inventory.yard, inventory.crawl_publication,
    inventory.vin_decode_cache, inventory.search_visibility, inventory.yard_page_publication,
    inventory.yard_arrival_baseline, inventory.car_sitemap,
    search.vehicle, search.yard_point, bounties.bounty, auth."user" CASCADE`;
  const sha = "a".repeat(64);
  yield* sql`INSERT INTO inventory.search_visibility VALUES (true, ${t0}, '[]', '[{"source":"pyp","publishedAt":null}]')`;
  yield* sql`INSERT INTO inventory.yard_page_publication
    VALUES (true, ${sha}, ${sha}, ${t0}, 1, ${JSON.stringify(taxonomy)}::jsonb)`;
  yield* sql`INSERT INTO inventory.native_yard_directory (singleton, inputs, committed_at, taxonomy, catalog)
    VALUES (true, '[]', ${t0}, ${JSON.stringify(taxonomy)}::jsonb,
      '{"hubs":[],"makes":[],"chains":[],"legacyPypPaths":{}}')`;
  yield* sql`INSERT INTO inventory.car_sitemap(singleton, paths, last_published_at, captured_at,
      projection_sequence, capture_sha256, make_catalog)
    VALUES (true, ARRAY['/cars/ford'], ${t0}, ${t0}, 1, ${sha}, '{"pages":[],"routes":{},"history":[["/cars/fords","/cars/ford"]]}')`;
  yield* sql`INSERT INTO inventory.model_publication VALUES (true, ${t0}, 1,
    '{"makes":[],"retired":{"/cars/ford/f150":"/cars/ford/f-150"}}')`;
});

type Car = {
  readonly vin: string;
  readonly make?: string;
  readonly model?: string;
  readonly photo?: string;
  /** The yard's own arrival date. */
  readonly arrived?: string;
};

/** What one committed publication of a yard leaves in the database. */
export const publish = Effect.fnUntraced(function* (
  code: string,
  city: string,
  cars: readonly Car[],
  options: { readonly count?: number; readonly name?: string } = {},
) {
  const sql = yield* SqlClient.SqlClient;
  const at = yield* Clock.currentTimeMillis;

  const input = {
    source: "pyp" as const,
    code,
    name: `Pick Your Part - ${options.name ?? city}`,
    city,
    state: "MD",
    lat: 39.2,
    lng: -76.7,
    count: options.count ?? cars.length,
    inventoryUrl: null,
    publishedAt: at,
    departedAt: null,
    metadata: null,
    check: { at, lastArrivalAt: at },
  };

  const [context] = YardContext.contexts([input], {
    capturedAt: at,
    publications: [{ source: "pyp", publishedAt: at }],
    ownerHidden: [],
  });

  if (!context) throw new Error("Expected a yard context");
  const path = context.yard.path.href;

  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`INSERT INTO inventory.yard(source, code, name, city, state, lat, lng, updated_at)
        VALUES ('pyp', ${code}, ${context.yard.name}, ${city}, 'MD', 39.2, -76.7, ${at})
        ON CONFLICT (source, code) DO UPDATE SET updated_at = excluded.updated_at`;
      yield* sql`INSERT INTO inventory.crawl_publication(source, yard, day, started_at, digest, accepted, observed, committed_at)
        VALUES ('pyp', ${code}, ${new Date(at).toISOString().slice(0, 10)}::date, ${at}, ${"b".repeat(64)}, 1, 1, ${at})
        ON CONFLICT (source, yard, day) DO UPDATE SET committed_at = excluded.committed_at`;
      yield* sql`DELETE FROM inventory.vehicle WHERE source = 'pyp' AND location_code = ${code}`;

      for (const { vin, make = "Ford", model = "F-150", photo = null, arrived = null } of cars)
        yield* sql`INSERT INTO inventory.vehicle(vin, source, location_code, location_name, state, state_abbr,
            year, make, model, image_url, available_date, lat, lng, first_seen_at, last_seen_at)
          VALUES (${vin}, 'pyp', ${code}, ${context.yard.name}, 'Maryland', 'MD', 2010, ${make}, ${model}, ${photo}, ${arrived},
            39.2, -76.7, ${at}, ${at})`;
      yield* sql`INSERT INTO search.yard_point(source, location_code, service, lat, lng, vehicles)
        VALUES ('pyp', ${code}, 'self_service', 39.2, -76.7, ${cars.length})
        ON CONFLICT (source, location_code, service, lat, lng) DO UPDATE SET vehicles = excluded.vehicles`;
      yield* sql`DELETE FROM inventory.native_yard_context WHERE source = 'pyp' AND code = ${code}`;
      yield* sql`INSERT INTO inventory.native_yard_context(path, source, code, context)
        VALUES (${path}, 'pyp', ${code}, ${JSON.stringify(context)}::jsonb)`;
      yield* sql`UPDATE inventory.native_yard_directory SET committed_at = ${at}, inputs =
        (SELECT coalesce(jsonb_agg(i), '[]') FROM jsonb_array_elements(inputs) i WHERE i->>'code' <> ${code})
        || ${JSON.stringify([input])}::jsonb`;
    }),
  );

  return path;
});

/** One database for a test file: starting one takes longer than the tests do. */
export function snapshotDatabase() {
  const database = ManagedRuntime.make(PgliteClient.layer());
  const schema = database.runPromise(createSchema);

  return {
    run: async <E>(body: Effect.Effect<void, E, SqlClient.SqlClient>) => {
      await schema;
      await database.runPromise(
        reset.pipe(Effect.andThen(body), Effect.provide(TestClock.layer())),
      );
    },
    dispose: () => database.dispose(),
  };
}
