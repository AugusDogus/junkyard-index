import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { PgClient, PgMigrator } from "@effect/sql-pg";
import { Config, Effect } from "effect";
import { createInventory } from "./migrations/inventory.ts";

import { indexSearchFilters } from "./migrations/search-filters.ts";
import { createSearch } from "./migrations/search.ts";

const migrate = PgMigrator.run({
  loader: PgMigrator.fromRecord({
    "1_inventory": createInventory,
    "2_search": createSearch,
    "3_search_filters": indexSearchFilters,
  }),
});

NodeRuntime.runMain(
  Effect.gen(function* () {
    const url = yield* Config.Redacted("PG_MIGRATION_URL");

    const completed = yield* migrate.pipe(
      Effect.provide(PgClient.layer({ url, maxConnections: 1, prepare: false })),
      Effect.provide(NodeServices.layer),
    );

    yield* Effect.logInfo("Applied Postgres migrations", { completed });
  }),
);
