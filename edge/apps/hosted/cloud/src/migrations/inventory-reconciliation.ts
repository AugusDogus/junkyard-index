import { Effect } from "effect";
import { SqlClient } from "effect/sql";

export const createReconciliations = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE inventory.reconciliation (
    revision bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    parent_sha256 text NOT NULL UNIQUE CHECK (parent_sha256 ~ '^[0-9a-f]{64}$'),
    sha256 text NOT NULL UNIQUE CHECK (sha256 ~ '^[0-9a-f]{64}$' AND sha256 <> parent_sha256),
    yards integer NOT NULL CHECK (yards > 0),
    vehicles integer NOT NULL CHECK (vehicles >= 0),
    published_at timestamptz NOT NULL DEFAULT clock_timestamp()
  )`;
});
