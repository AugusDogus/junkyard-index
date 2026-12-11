import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import { PgClient } from "@effect/sql-pg";
import { Config, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { projectSearchRows, publishFacetCounts } from "./search/publish.ts";

class BuildFailed extends Schema.TaggedError<BuildFailed>()("BuildFailed", {
  message: Schema.String,
}) {}

const build = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      // Fence both input tables and both derived tables until their counts agree.
      yield* sql`LOCK TABLE inventory.yard, inventory.vehicle IN SHARE MODE`;
      yield* sql`LOCK TABLE search.vehicle, search.facet_count IN SHARE ROW EXCLUSIVE MODE`;

      const nonempty =
        yield* sql`SELECT 1 WHERE EXISTS (SELECT FROM search.vehicle) OR EXISTS (SELECT FROM search.facet_count)`;

      if (nonempty.length)
        return yield* new BuildFailed({
          message: "Search already contains data. The initial build requires empty search tables.",
        });
      const total = yield* projectSearchRows(sql`inventory.vehicle v`);
      const receipt = yield* publishFacetCounts;

      if (
        !total ||
        receipt.inventory !== total ||
        receipt.indexed !== total ||
        receipt.counted !== total
      )
        return yield* new BuildFailed({
          message:
            "Inventory, index and facet counts do not reconcile. The transaction will roll back.",
        });

      return receipt;
    }),
  );
});

NodeRuntime.runMain(
  Effect.gen(function* () {
    const url = yield* Config.Redacted("PG_MIGRATION_URL");

    const receipt = yield* build.pipe(
      Effect.provide(PgClient.layer({ url, maxConnections: 1, prepare: false })),
    );

    yield* Effect.logInfo("Published initial search index", receipt);
  }),
);
