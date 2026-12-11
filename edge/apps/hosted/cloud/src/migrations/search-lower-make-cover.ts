import { Effect } from "effect";
import { SqlClient } from "effect/sql";

export const indexSearchLowerMakeCover = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`CREATE INDEX IF NOT EXISTS lower_make_count ON search.vehicle (lower(make)) INCLUDE (make)`;

  yield* sql`ANALYZE search.vehicle`;
});
