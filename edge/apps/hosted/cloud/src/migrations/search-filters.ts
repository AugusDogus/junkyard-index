import { Effect } from "effect";
import { SqlClient } from "effect/sql";

export const indexSearchFilters = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE INDEX newest_make_model ON search.vehicle (
    lower(make), lower(card->>'model'), known DESC, arrival_ts DESC, vin
  )`;
  yield* sql`CREATE INDEX yard_name_arrivals ON search.vehicle (
    lower(card->>'locationName'), arrival_ts DESC
  )`;
  yield* sql`ANALYZE search.vehicle`;
});
