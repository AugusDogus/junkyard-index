import assert from "node:assert/strict";
import { VinDecode } from "@junkyard-index/inventory/published-vehicle";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { StoredVehicle } from "../src/publication/changes.ts";
import type { CensusPart } from "../src/publication/contracts.ts";
import { reconcileYardInventory } from "../src/publication/reconcile-yard.ts";
import { projectSearchRows } from "../src/search/publish.ts";

const fixture = Schema.Struct({
  vehicles: Schema.NonEmptyArray(StoredVehicle),
  decodes: Schema.Array(Schema.Struct({ pattern: Schema.String, data: Schema.NullOr(VinDecode) })),
});

export const readCatalogPredecessor = async (path: string) =>
  Schema.decodeUnknownSync(fixture)(await Bun.file(path).json());

// Use a populated predecessor even in the self-contained replay. A retained capture can
// replace it with the complete incumbent rows and the publisher's actual decode inputs.
export const seedCatalogPredecessor = Effect.fnUntraced(function* (
  parts: readonly CensusPart[],
  at: number,
  prior: typeof fixture.Type | undefined,
) {
  const sql = yield* SqlClient.SqlClient;
  const yard = parts[0]?.yards[0];
  const vehicle = parts[0]?.vehicles[0];
  assert(yard && vehicle);

  if (prior) {
    assert(prior.vehicles.every((v) => v.source === yard.source && v.location_code === yard.code));
    yield* sql`INSERT INTO inventory.yard(source,code,name,city,state,operator,updated_at)
      VALUES(${yard.source},${yard.code},${yard.name},${yard.city},${yard.state},${yard.operator},${at})`;
    yield* sql`INSERT INTO inventory.vehicle SELECT * FROM jsonb_populate_recordset(NULL::inventory.vehicle,${JSON.stringify(prior.vehicles)}::jsonb)`;
    yield* sql`INSERT INTO inventory.vin_decode_cache(pattern,data,updated_at)
      SELECT pattern,data,0 FROM jsonb_to_recordset(${JSON.stringify(prior.decodes)}::jsonb) AS d(pattern text,data jsonb)
      ON CONFLICT(pattern) DO UPDATE SET data=excluded.data`;
    yield* projectSearchRows(
      sql`inventory.vehicle v JOIN (SELECT ${yard.source}::text AS source) s USING(source)`,
    );
  } else {
    yield* sql.withTransaction(
      reconcileYardInventory(
        { yards: [yard], vehicles: [vehicle], observedVins: [vehicle.vin] },
        at,
        { source: yard.source, code: yard.code, keepsOwner: () => false },
      ),
    );
  }

  yield* sql`CREATE TABLE catalog_predecessor AS SELECT * FROM inventory.vehicle WHERE source=${yard.source}`;

  const [summary] = yield* sql<{ total: number; active: number }>`SELECT count(*)::int AS total,
    count(*) FILTER(WHERE missing_since_at IS NULL)::int AS active FROM catalog_predecessor`;

  assert(summary);

  return summary;
});

export const verifyCatalogPredecessor = Effect.fnUntraced(function* (
  parts: readonly CensusPart[],
  claim: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const present = parts.flatMap((p) => p.vehicles.map((v) => v.vin));

  const [difference] = yield* sql<{ clocks: number; missing: number; listings: number }>`SELECT
    count(*) FILTER(WHERE (to_jsonb(p) - ARRAY['first_seen_at','last_seen_at','missing_since_at','missing_run_count'])
      IS DISTINCT FROM (to_jsonb(v) - ARRAY['first_seen_at','last_seen_at','missing_since_at','missing_run_count']))::int AS listings,
    count(*) FILTER(WHERE v.vin IS NULL OR (v.first_seen_at,v.last_seen_at) IS DISTINCT FROM (p.first_seen_at,CASE WHEN s.vin IS NULL THEN p.last_seen_at ELSE ${claim} END))::int AS clocks,
    count(*) FILTER(WHERE (v.missing_since_at,v.missing_run_count) IS DISTINCT FROM
      (CASE WHEN s.vin IS NULL THEN coalesce(p.missing_since_at,${claim}) END,
       CASE WHEN s.vin IS NULL THEN coalesce(p.missing_run_count,0)+1 ELSE 0 END))::int AS missing
    FROM catalog_predecessor p LEFT JOIN inventory.vehicle v USING(vin)
    LEFT JOIN jsonb_array_elements_text(${JSON.stringify(present)}::jsonb) s(vin) ON p.vin=s.vin`;

  assert.deepEqual(
    difference,
    { clocks: 0, missing: 0, listings: 0 },
    "Incumbent observation clocks and missing transitions must match on a populated predecessor",
  );
});
