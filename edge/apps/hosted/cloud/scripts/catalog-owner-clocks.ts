import assert from "node:assert/strict";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import type { CensusPart } from "../src/publication/contracts.ts";
import { reconcileYardInventory } from "../src/publication/reconcile-yard.ts";

export const verifyCatalogOwnerClocks = Effect.fnUntraced(function* (
  part: CensusPart,
  keepsOwner: (source: string) => boolean,
) {
  const sql = yield* SqlClient.SqlClient;
  const template = part.vehicles[0];
  const yard = part.yards[0];
  assert(template && yard);

  const scope = {
    source: yard.source,
    code: yard.code,
    keepsOwner: (owner: string, missing: number | null) => missing === null && keepsOwner(owner),
  };

  const clock = 10 * 86_400_000;
  const prior = 1_000;

  const fixture = [
    "changed",
    "expired",
    "explicit",
    "higher",
    "lower",
    "missing",
    "restored",
    "unchanged",
  ].map((vin) => ({ ...template, vin }));

  const vins = fixture.map((v) => v.vin);
  const page = { vins, baselined: true, reprojectYard: false };

  const reconcile = (
    vehicles: typeof fixture,
    observedVins: string[],
    explicit: string[],
    at: number,
  ) =>
    sql.withTransaction(
      reconcileYardInventory(
        { yards: [yard], vehicles, observedVins, explicitlyObservedVins: new Set(explicit) },
        at,
        scope,
        page,
      ),
    );

  yield* reconcile(fixture, vins, [], prior);
  yield* sql`INSERT INTO inventory.yard(source,code,name,city,state,updated_at)
    VALUES ('pyp','clock-owner','High','City','MI',1),('pratt','clock-owner','Low','City','MI',1)`;
  yield* sql`UPDATE inventory.vehicle SET source='pyp', location_code='clock-owner' WHERE vin IN ('higher','explicit')`;
  yield* sql`UPDATE inventory.vehicle SET source='pratt', location_code='clock-owner' WHERE vin='lower'`;
  yield* sql`UPDATE inventory.vehicle SET missing_since_at=${prior},missing_run_count=1 WHERE vin IN ('expired','explicit','restored')`;

  const accepted = fixture.flatMap((v) => {
    if (["expired", "explicit", "missing"].includes(v.vin)) return [];

    return [v.vin === "changed" ? { ...v, color: "Changed" } : v];
  });

  const observed = [...accepted.map((v) => v.vin), "explicit"];

  yield* reconcile(accepted, observed, ["explicit"], clock);

  const actual =
    yield* sql`SELECT v.vin,v.source,v.last_seen_at::float8 AS last,v.missing_since_at::float8 AS missing,
    v.missing_run_count AS count,o.observed_at::float8 AS guard FROM inventory.vehicle v
    LEFT JOIN inventory.vehicle_observation o USING(vin)
    WHERE v.vin IN (SELECT jsonb_array_elements_text(${JSON.stringify(vins)}::jsonb)) ORDER BY v.vin`;

  const expected = (
    vin: string,
    source: string,
    last: number,
    missing: number | null,
    count: number,
    guard: number | null,
  ) => ({ vin, source, last, missing, count, guard });

  assert.deepEqual(actual, [
    expected("changed", yard.source, clock, null, 0, null),
    expected("explicit", "pyp", clock, null, 0, null),
    expected("higher", "pyp", prior, null, 0, clock),
    expected("lower", yard.source, clock, null, 0, null),
    expected("missing", yard.source, prior, clock, 1, null),
    expected("restored", yard.source, clock, null, 0, null),
    expected("unchanged", yard.source, prior, null, 0, clock),
  ]);
  // An older publisher may neither claim a protected VIN nor mark it missing.
  assert(
    yield* Effect.isFailure(
      sql.withTransaction(
        sql`UPDATE inventory.vehicle SET last_seen_at=${clock - 1} WHERE vin='higher'`,
      ),
    ),
  );
});
