import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import { PgClient } from "@effect/sql-pg";
import { Vehicle, Yard } from "@junkyard-index/inventory";
import { Config, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { indexRecord } from "./search/index-record.ts";

class BuildFailed extends Schema.TaggedError<BuildFailed>()("BuildFailed", {
  message: Schema.String,
}) {}

const Batch = Schema.Array(Schema.Struct({ vehicle: Vehicle, yard: Yard }));

const Receipt = Schema.Tuple([
  Schema.Struct({ inventory: Schema.Int, indexed: Schema.Int, counted: Schema.Int }),
]);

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
      let after: string | undefined;
      let total = 0;

      while (true) {
        const page = yield* sql`SELECT row_to_json(v) AS vehicle, row_to_json(y) AS yard
        FROM inventory.vehicle v JOIN inventory.yard y ON (y.source, y.code) = (v.source, v.location_code)
        ${after === undefined ? sql`` : sql`WHERE v.vin > ${after}`} ORDER BY v.vin LIMIT 1500`;

        const rows = yield* Schema.decodeUnknownEffect(Batch)(page).pipe(
          Effect.mapError(
            () =>
              new BuildFailed({
                message: `Source rows after ${total} indexed vehicles failed schema validation. The transaction will roll back.`,
              }),
          ),
        );

        const last = rows.at(-1);

        if (!last) break;
        const records = rows.map(({ vehicle, yard }) => indexRecord(vehicle, yard));
        yield* sql`INSERT INTO search.vehicle (
        vin, search_vin, source, location_code, service, make, make_aliases, year, color,
        known, arrival_ts, first_seen, alert_eligible, vin_tokens, search_tokens, words, card
      ) SELECT vin, search_vin, source, location_code, service, make, make_aliases, year, color,
        known, arrival_ts, first_seen, alert_eligible, vin_tokens, search_tokens, to_tsvector('simple', words), card
        FROM jsonb_to_recordset(${JSON.stringify(records)}::jsonb) AS r(
          vin text, search_vin text, source text, location_code text, service text, make text,
          make_aliases text[], year integer, color text, known smallint, arrival_ts bigint, first_seen bigint,
          alert_eligible boolean, vin_tokens text[], search_tokens text[], words text, card jsonb
        )`;
        total += rows.length;
        after = last.vehicle.vin;

        if (total % 30000 === 0) yield* Effect.logInfo("Projected vehicles", { total });
      }

      yield* sql`INSERT INTO search.facet_count (source, location_code, service, make, make_aliases, year, color, vehicles)
      SELECT source, location_code, service, make, make_aliases, year, color, count(*)
      FROM search.vehicle GROUP BY source, location_code, service, make, make_aliases, year, color`;

      const [receipt] = yield* Schema.decodeUnknownEffect(Receipt)(
        yield* sql`SELECT
      (SELECT count(*)::integer FROM inventory.vehicle) AS inventory,
      (SELECT count(*)::integer FROM search.vehicle) AS indexed,
      (SELECT coalesce(sum(vehicles),0)::integer FROM search.facet_count) AS counted`,
      );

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
