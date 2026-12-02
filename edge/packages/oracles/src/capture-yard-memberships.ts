import { createHash } from "node:crypto";
import { PgClient } from "@effect/sql-pg";
import { Config, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { captureRows } from "./capture-rows.ts";
import { CaptureFailed, publishCapture } from "./private-capture.ts";

const turso = `SELECT record FROM (
  SELECT json_array('yard',source,code) AS record FROM yard
  UNION ALL
  SELECT json_array('vehicles',source,location_code,
    json_group_array(json_array(vin,missing_since_at IS NULL)))
  FROM vehicle GROUP BY source,location_code
  UNION ALL
  SELECT json_array('totals',(SELECT count(*) FROM yard),count(*),count(*) FILTER (WHERE missing_since_at IS NULL))
  FROM vehicle
) ORDER BY record` as const;

const postgres = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql`SELECT record FROM (
    SELECT json_build_array('yard',source,code)::text AS record FROM inventory.yard
    UNION ALL
    SELECT json_build_array('vehicles',source,location_code,
      json_agg(json_build_array(vin,(missing_since_at IS NULL)::int) ORDER BY vin COLLATE "C"))::text
    FROM inventory.vehicle GROUP BY source,location_code
    UNION ALL
    SELECT json_build_array('totals',(SELECT count(*) FROM inventory.yard),count(*),
      count(*) FILTER (WHERE missing_since_at IS NULL))::text FROM inventory.vehicle
  ) snapshot ORDER BY record COLLATE "C"`;

  return yield* Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ record: Schema.String })))(
    rows,
  );
});

const capture = Effect.gen(function* () {
  const [side, output] = process.argv.slice(2);

  if (!output || (side !== "turso" && side !== "postgres"))
    return yield* new CaptureFailed({
      message: "Pass turso or postgres and a new private NDJSON filename.",
    });

  const startedAt = new Date().toISOString();

  if (side === "turso") {
    const receipt = yield* captureRows(output, "all yard VIN memberships", turso);

    return { side, startedAt, completedAt: new Date().toISOString(), ...receipt };
  }

  const url = yield* Config.Redacted("PG_YARD_READ_URL");

  const rows = yield* postgres.pipe(
    Effect.provide(PgClient.layer({ url, maxConnections: 1, prepare: false, ssl: true })),
  );

  const bytes = rows.map((row) => row.record + "\n").join("");
  yield* publishCapture(output, bytes);

  return {
    side,
    startedAt,
    completedAt: new Date().toISOString(),
    rows: rows.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
});

console.log(JSON.stringify(await Effect.runPromise(capture)));
