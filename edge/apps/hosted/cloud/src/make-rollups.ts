import { MakeRollup } from "@junkyard-index/inventory/make-pages";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";

export const readMakeRollups = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  return yield* Schema.decodeUnknownEffect(Schema.Array(MakeRollup))(
    yield* sql`SELECT source, location_code, make, model, count(*)::int, min(year), max(year)
      FROM inventory.vehicle WHERE missing_since_at IS NULL
      GROUP BY source,location_code,make,model
      ORDER BY source COLLATE "C",location_code COLLATE "C",make COLLATE "C",model COLLATE "C"`
      .values,
  );
});
