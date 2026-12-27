import { Effect } from "effect";
import { SqlClient } from "effect/sql";

// Preserves 308 redirects when an existing yard's canonical path changes (for
// example when a provider renames a yard or updates its city).
export const createYardPathRedirect = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`CREATE TABLE IF NOT EXISTS inventory.yard_path_redirect (
    old_path text PRIMARY KEY CHECK (old_path ~ '^/junkyards/[a-z0-9-]+/[a-z0-9-]+$'),
    source text NOT NULL,
    code text NOT NULL,
    recorded_at bigint NOT NULL CHECK (recorded_at >= 0)
  )`;

  yield* sql`CREATE INDEX IF NOT EXISTS yard_path_redirect_source_code_idx
    ON inventory.yard_path_redirect (source, code)`;

  yield* sql`INSERT INTO inventory.yard_path_redirect (old_path, source, code, recorded_at)
    SELECT o.path, o.source, o.code,
      coalesce((SELECT committed_at FROM inventory.native_yard_directory WHERE singleton), 0)
    FROM inventory.yard_page_context o
    JOIN inventory.native_yard_context n USING (source, code)
    WHERE o.path <> n.path
      AND NOT EXISTS (SELECT 1 FROM inventory.native_yard_context live WHERE live.path = o.path)
    ON CONFLICT (old_path) DO NOTHING`;
});
