import { effectiveLastSeenAtSql } from "@junkyard-index/inventory/effective-last-seen";
import { STALE_LABEL_AFTER_MS, YardFreshness } from "@junkyard-index/inventory/yard-freshness";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";

const FreshnessRows = Schema.Array(
  Schema.Struct({
    kind: Schema.Literals(["yard", "vehicle"]),
    key: Schema.String,
    at: Schema.Finite,
  }),
);

const TableNameRows = Schema.Array(Schema.Struct({ tablename: Schema.String }));

export const readPageFreshness = Effect.fnUntraced(function* (
  pairs: readonly { readonly source: string; readonly code: string }[],
  vins: readonly string[],
  now: number,
  preloaded?: ReadonlyMap<string, number | null>,
) {
  const yards = new Map<string, number | null>(preloaded);
  const vehicles = new Map<string, number>();
  let queryYards = preloaded === undefined && pairs.length > 0;
  let queryVehicles = vins.length > 0;

  if (!queryYards && !queryVehicles) return { yards, vehicles };

  const sql = yield* SqlClient.SqlClient;

  if (preloaded === undefined) {
    const tables = new Set(
      (yield* Schema.decodeUnknownEffect(TableNameRows)(
        yield* sql`SELECT tablename FROM pg_catalog.pg_tables
            WHERE schemaname='inventory' AND tablename IN ('yard','vehicle')`,
      )).map((r) => r.tablename),
    );

    queryYards = queryYards && tables.has("yard");
    queryVehicles = queryVehicles && tables.has("vehicle") && tables.has("yard");

    if (!queryYards && !queryVehicles) return { yards, vehicles };
  }

  const yardSql = sql`SELECT 'yard' AS kind, (y.source || ':' || y.code) AS key, y.updated_at::float8 AS at
    FROM jsonb_to_recordset(${JSON.stringify(pairs)}::jsonb) k(source text, code text)
    JOIN inventory.yard y ON (y.source, y.code) = (k.source, k.code)`;

  const effectiveLastSeen = effectiveLastSeenAtSql(sql, "v", "y");
  const staleCutoff = Math.trunc(now) - STALE_LABEL_AFTER_MS;

  const vehicleSql = sql`SELECT 'vehicle' AS kind, v.vin AS key, (${effectiveLastSeen})::float8 AS at
    FROM jsonb_array_elements_text(${JSON.stringify(vins)}::jsonb) k(vin)
    JOIN inventory.vehicle v ON v.vin = k.vin
    JOIN inventory.yard y ON (y.source, y.code) = (v.source, v.location_code)
    WHERE (${effectiveLastSeen}) <= ${staleCutoff}`;

  const rows = yield* Schema.decodeUnknownEffect(FreshnessRows)(
    yield* queryYards && queryVehicles
      ? sql`${yardSql} UNION ALL ${vehicleSql}`
      : queryYards
        ? yardSql
        : vehicleSql,
  );

  for (const row of rows) {
    if (row.kind === "yard") yards.set(row.key, row.at > 0 ? row.at : null);
    else if (row.at > 0) vehicles.set(row.key, row.at);
  }

  return { yards, vehicles };
});

export function staleConfirmedAt(
  confirmations: ReadonlyMap<string, number | null>,
  source: string,
  code: string,
  now: number,
  vehicleLastSeenAt?: number,
): number | undefined {
  const confirmedAt = YardFreshness.vehicleConfirmedAt(
    confirmations.get(YardFreshness.yardKey(source, code)) ?? null,
    vehicleLastSeenAt ?? null,
  );

  if (confirmedAt === null || !YardFreshness.isStaleLabel(confirmedAt, now)) return undefined;

  return Math.trunc(confirmedAt);
}
