import { Effect } from "effect";
import { SqlClient } from "effect/sql";

export const createSourcePause = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE inventory.source_pause (
    singleton boolean PRIMARY KEY CHECK (singleton),
    captured_at bigint NOT NULL CHECK (captured_at > 0),
    owner_paused jsonb NOT NULL CHECK (jsonb_typeof(owner_paused) = 'array'),
    flag_paused jsonb NOT NULL CHECK (jsonb_typeof(flag_paused) = 'array'),
    authority text NOT NULL DEFAULT 'incumbent' CHECK (authority IN ('incumbent', 'native')),
    CHECK (authority = 'incumbent' OR flag_paused = '[]'::jsonb)
  )`;
});
