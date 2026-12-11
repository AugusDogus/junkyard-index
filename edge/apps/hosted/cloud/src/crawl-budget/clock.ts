import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";

export const databaseTime = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::float8 AS ms`;

  const [clock] = yield* Schema.decodeUnknownEffect(
    Schema.Tuple([Schema.Struct({ ms: Schema.Int })]),
  )(rows);

  return clock.ms;
});
