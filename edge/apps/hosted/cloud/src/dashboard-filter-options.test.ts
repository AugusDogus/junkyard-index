import { PgliteClient } from "@effect/sql-pglite";
import { expect, test } from "bun:test";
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
