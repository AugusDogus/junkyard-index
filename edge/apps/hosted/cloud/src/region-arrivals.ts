import { ArrivalGroup } from "@junkyard-index/inventory/region-directory";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";

export const readRegionArrivals = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  return yield* Schema.decodeUnknownEffect(Schema.Array(ArrivalGroup))(
    yield* sql`SELECT source,location_code AS "locationCode",state_abbr AS state,available_date AS available,
      observed_arrival_at::float8 AS observed,count(*)::int AS count
      FROM inventory.vehicle WHERE missing_since_at IS NULL
      AND (available_date IS NOT NULL OR observed_arrival_at IS NOT NULL)
      GROUP BY 1,2,3,4,5`,
  );
});
