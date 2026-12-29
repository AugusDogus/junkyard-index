import { Effect } from "effect";
import { SqlClient } from "effect/sql";

// Expand-only metadata DDL for per-yard census last_seen_at and frozen kept-car
// last_seen_at. Both columns start NULL with zero table rewrite and zero
// backfill scan; readers fall back to v.last_seen_at while y.last_seen_at is
// NULL until follow-up PR 2 writers populate them per yard on publish.
export const addYardLastSeenAt = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`SET LOCAL lock_timeout = '500ms'`;
      yield* sql`ALTER TABLE inventory.yard ADD COLUMN IF NOT EXISTS last_seen_at bigint`;
      yield* sql`ALTER TABLE inventory.vehicle ADD COLUMN IF NOT EXISTS kept_last_seen_at bigint`;
    }),
  );
});
