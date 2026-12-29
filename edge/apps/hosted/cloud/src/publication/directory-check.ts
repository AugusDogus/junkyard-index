import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { unlistedSource } from "./directory.ts";

/**
 * The yards whose directory count is not their number of live cars. A save counts only the yards
 * it touched, so it cannot notice a yard that went wrong some other way. One statement reads both
 * sides at the same moment, so a save in progress never looks like a difference.
 */
export const readDirectoryDifferences = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* Schema.decodeUnknownEffect(
    Schema.Array(Schema.Struct({ path: Schema.String })),
  )(
    // A yard without a page has no path, so it is reported as the directory itself.
    yield* sql`WITH live AS (
        SELECT source, location_code AS code, count(*)::int AS cars FROM inventory.vehicle
        WHERE missing_since_at IS NULL AND source <> ${unlistedSource} GROUP BY 1, 2
      ),
      listed AS (
        SELECT i.source, i.code, i.count AS cars FROM inventory.native_yard_directory,
          jsonb_to_recordset(inputs) i(source text, code text, count int) WHERE i.count > 0
      )
      SELECT DISTINCT coalesce(c.path, 'directory') AS path
      FROM live FULL JOIN listed USING (source, code)
      LEFT JOIN inventory.native_yard_context c USING (source, code)
      WHERE live.cars IS DISTINCT FROM listed.cars ORDER BY path`,
  );

  return rows.map((row) => row.path);
});
