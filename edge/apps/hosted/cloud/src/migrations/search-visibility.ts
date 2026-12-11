import { Effect } from "effect";
import { SqlClient } from "effect/sql";

export const createSearchVisibility = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE inventory.search_visibility (
    singleton boolean PRIMARY KEY CHECK (singleton),
    captured_at bigint NOT NULL CHECK (captured_at >= 0),
    owner_hidden jsonb NOT NULL CHECK (jsonb_typeof(owner_hidden) = 'array'),
    publications jsonb NOT NULL CHECK (jsonb_typeof(publications) = 'array' AND jsonb_array_length(publications) > 0)
  )`;
});
