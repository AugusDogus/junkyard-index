import { Effect } from "effect";
import { SqlClient } from "effect/sql";

export const indexFacetCountYardVehicles = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`CREATE INDEX IF NOT EXISTS idx_facet_count_on_source_location_code_vehicles ON search.facet_count USING btree (source, location_code, vehicles)`;

  yield* sql`ANALYZE search.facet_count`;
});
