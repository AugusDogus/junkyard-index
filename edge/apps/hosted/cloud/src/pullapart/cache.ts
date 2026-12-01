import { PullapartStoredEnrichment } from "@junkyard-index/crawlers/pullapart-cache";
import type { PullapartRow } from "@junkyard-index/crawlers/pullapart-wire";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";

// The caller applies the native VIN/ticket/yard and seven-day refresh checks.
export const loadPullapartCache = Effect.fnUntraced(function* (rows: readonly PullapartRow[]) {
  const vins = new Set<string>();

  for (const row of rows) {
    const vin = row.vin.trim();

    if (vin) vins.add(vin);
  }

  if (!vins.size) return [];
  const sql = yield* SqlClient.SqlClient;

  return yield* Schema.decodeUnknownEffect(Schema.Array(PullapartStoredEnrichment))(
    yield* sql`SELECT vin,source,stock_number AS "stockNumber",location_code AS "locationCode",
      color,image_url AS "imageUrl",engine,trim,transmission FROM inventory.vehicle
      WHERE source='pullapart' AND vin IN (SELECT jsonb_array_elements_text(${JSON.stringify([...vins])}::jsonb))`,
  );
});
