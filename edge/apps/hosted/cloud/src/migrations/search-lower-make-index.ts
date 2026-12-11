import { Effect } from "effect";
import { SqlClient } from "effect/sql";

export const indexSearchLowerMake = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`CREATE INDEX IF NOT EXISTS newest_lower_make ON search.vehicle (
    lower(make),
    known DESC,
    arrival_ts DESC,
    vin
  )`;

  yield* sql`ANALYZE search.vehicle`;
});
