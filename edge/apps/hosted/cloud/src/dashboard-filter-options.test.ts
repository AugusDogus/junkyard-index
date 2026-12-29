import { PgliteClient } from "@effect/sql-pglite";
import { afterAll, expect, test } from "bun:test";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { dashboardFilterOptions } from "./dashboard-filter-options.ts";
import { createCrawlerPublication } from "./migrations/crawler-publication.ts";
import {
  addLegacyInventoryPaths,
  createDirectorySitemaps,
} from "./migrations/directory-sitemap.ts";
import { createInventory } from "./migrations/inventory.ts";
import { createNativeYardDirectory } from "./migrations/native-yard-directory.ts";
import { addPublicationClock } from "./migrations/publication-clock.ts";
import { createSearch } from "./migrations/search.ts";
import { createYardPageContexts } from "./migrations/yard-page-context.ts";
import { snapshotDatabase } from "./yard-snapshots/fixtures.ts";

test("dashboardFilterOptions omits unlisted and hidden sources from filter choices", async () => {
  const options = await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      yield* sql`CREATE TABLE effect_sql_migrations (migration_id integer PRIMARY KEY)`;
      yield* sql`INSERT INTO effect_sql_migrations(migration_id) SELECT generate_series(1, 37)`;
      yield* createInventory;
      yield* createSearch;
      yield* createDirectorySitemaps;
      yield* addLegacyInventoryPaths;
      yield* createCrawlerPublication;
      yield* addPublicationClock;
      yield* createYardPageContexts;
      yield* createNativeYardDirectory;

      return yield* dashboardFilterOptions(["allied"]);
    }).pipe(Effect.provide(PgliteClient.layer())),
  );

  expect(options.sources).not.toContain("thoroldauto");
  expect(options.sources).not.toContain("upullitne");
  expect(options.sources).not.toContain("brandywine");
  expect(options.sources).not.toContain("allied");
  expect(options.sources).toContain("pyp");
});

const { run, dispose } = snapshotDatabase();

afterAll(dispose);

test(
  "makes and colors come from every yard the buyer can see, and from no other",
  () =>
    run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO inventory.yard(source, code, name, city, state, updated_at) VALUES
        ('pyp', '1', 'One', 'Elkridge', 'MD', 1), ('pyp', '2', 'Two', 'Laurel', 'MD', 1),
        ('row52', '3', 'Three', 'Dayton', 'OH', 1)`;

        const cars = [
          ["1", "pyp", "Ford", "Red"],
          ["1", "pyp", "Ford", null],
          ["2", "pyp", "Ford", "Blue"],
          ["2", "pyp", "Honda", "Blue"],
          ["3", "row52", "Acura", ""],
          ["3", "row52", "Honda", "Red"],
        ];

        for (const [i, [code, source, make, color]] of cars.entries()) {
          const vin = `VIN${i}`;
          yield* sql`INSERT INTO inventory.vehicle(vin, source, year, make, model, color, location_code,
            location_name, state, state_abbr, lat, lng, first_seen_at, last_seen_at)
          VALUES (${vin}, ${source}, 2000, ${make}, 'M', ${color}, ${code}, 'Yard', 'Ohio', 'OH', 1, 1, 1, 1)`;
          yield* sql`INSERT INTO search.vehicle(vin, search_vin, source, location_code, service, make,
            make_aliases, year, color, known, arrival_ts, first_seen, alert_eligible, vin_tokens,
            search_tokens, words, card)
          VALUES (${vin}, ${vin}, ${source}, ${code}, 'unknown', ${make}, '{}', 2000, ${color}, 1, 1, 1,
            false, '{}', '{}', '', ${JSON.stringify({ objectID: vin, _geoloc: { lat: 1, lng: 1 } })}::jsonb)`;
        }

        const lists = (...hidden: Parameters<typeof dashboardFilterOptions>) =>
          dashboardFilterOptions(...hidden).pipe(
            Effect.map(({ makes, colors }) => ({ makes, colors })),
          );

        expect(yield* lists([])).toEqual({
          makes: ["Acura", "Ford", "Honda"],
          colors: ["Blue", "Red"],
        });
        expect(yield* lists(["row52"], [{ source: "pyp", code: "2" }])).toEqual({
          makes: ["Ford"],
          colors: ["Red"],
        });
        expect(yield* lists(["row52", "pyp"])).toEqual({ makes: [], colors: [] });
      }),
    ),
  30_000,
);
