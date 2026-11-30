import { Effect } from "effect";
import { SqlClient } from "effect/sql";

export const createDirectorySitemaps = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE inventory.directory_sitemap (
    kind text PRIMARY KEY CHECK (kind IN ('hubs','chains','makes')),
    entries jsonb NOT NULL CHECK (jsonb_typeof(entries)='array'),
    projection_sequence bigint NOT NULL CHECK (projection_sequence >= 0),
    captured_at bigint NOT NULL CHECK (captured_at >= 0),
    capture_sha256 text NOT NULL CHECK (capture_sha256 ~ '^[0-9a-f]{64}$')
  )`;
});
