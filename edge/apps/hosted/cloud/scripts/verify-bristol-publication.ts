import { strict as assert } from "node:assert";
import { PgClient } from "@effect/sql-pg";
import { Effect, Redacted, Schema } from "effect";
import { SqlClient } from "effect/sql";
import type { ClosedCensus } from "../src/inventory-census/inventory-changes.ts";
import { reconcileCensusInventory } from "../src/inventory-census/reconcile.ts";
import { projectSearchRows, publishFacetCounts } from "../src/search/publish.ts";

const day = 86400000,
  claim = 40 * day;

const yard = {
  source: "alshned",
  code: "bristol",
  name: "Alshned Auto Parts - Bristol",
  operator: "Alshned Auto Parts",
  address: "1231 Hayes Blvd suite b",
  city: "Bristol",
  state: "PA",
  postalCode: "19007",
  phone: "2678189509",
  email: null,
  websiteUrl: "https://alshnedauto.com",
  lat: 40.120438479353,
  lng: -74.856847323102,
} satisfies ClosedCensus["yards"][number];

function vehicle(vin: string): ClosedCensus["vehicles"][number] {
  return {
    source: yard.source,
    vin,
    year: 2000,
    make: "Ford",
    model: "Focus",
    stockNumber: null,
    color: null,
    imageUrl: null,
    availableDate: null,
    locationCode: yard.code,
    locationName: yard.name,
    locationCity: yard.city,
    state: "Pennsylvania",
    stateAbbr: "PA",
    lat: yard.lat,
    lng: yard.lng,
    detailsUrl: "https://example.invalid/fixture",
    partsUrl: null,
    pricesUrl: null,
    section: null,
    row: null,
    space: null,
    engine: null,
    transmission: null,
    trim: null,
  };
}

const accepted = ["high", "lower", "retired", "transfer", "new", "relist", "expired"];

const census: ClosedCensus = {
  yards: [yard],
  vehicles: accepted.map(vehicle),
  observedVins: [...accepted, "restored", "mirror", "observed-only"],
};

const verify = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO inventory.publication_bootstrap VALUES(true,repeat('a',64),12,0,0,0)`;
  yield* sql`INSERT INTO inventory.yard(source,code,name,city,state,updated_at)
    SELECT source,code,'Fixture','Bristol','PA',0 FROM (VALUES ('alshned','bristol'),('alshned','other'),('pyp','pa'),('brandywine','retired'),('autorecycler','3__LOOKUP__1729734766990x950099823086187300')) y(source,code)`;
  yield* sql`INSERT INTO inventory.vehicle(vin,source,location_code,year,make,model,location_name,state,state_abbr,lat,lng,first_seen_at,first_sighting,last_seen_at,observed_arrival_at,missing_since_at,missing_run_count)
    SELECT vin,source,code,2000,'Toyota','Corolla','Fixture','Pennsylvania','PA',0,0,10,'yard_backfill',20,11,missing,CASE WHEN missing IS NULL THEN 0 ELSE 1 END
    FROM (VALUES
      ('high','pyp','pa',NULL::bigint),('lower','autorecycler','3__LOOKUP__1729734766990x950099823086187300',NULL),('retired','brandywine','retired',NULL),
      ('transfer','pyp','pa',123),('restored','pyp','pa',123),('mirror','autorecycler','3__LOOKUP__1729734766990x950099823086187300',123),
      ('untouched','alshned','other',NULL),('first-miss','alshned','bristol',NULL),('delete','alshned','bristol',${claim - 3 * day}::bigint)) v(vin,source,code,missing)`;
  yield* sql`INSERT INTO inventory.vehicle_departure(vin,source,location_code,year,make,model,first_seen_at,first_sighting,departed_at,recorded_at)
    SELECT vin,source,code,2000,'Toyota','Corolla',first_seen,'yard_backfill',departed,1 FROM (VALUES
      ('relist','alshned','bristol',3, ${claim - 30 * day}::bigint),('relist','alshned','bristol',3,${claim - day}),('relist','pyp','pa',3,50),('relist','pyp','pa',4,51),
      ('expired','alshned','bristol',3,${claim - 30 * day - 1}),('transfer','pyp','pa',10,123),('restored','pyp','pa',10,123),('mirror','autorecycler','3__LOOKUP__1729734766990x950099823086187300',10,123),
      ('mirror','pyp','pa',10,120),('delete','alshned','bristol',10,${claim - 3 * day})) d(vin,source,code,first_seen,departed)`;
  yield* sql`INSERT INTO inventory.yard_arrival_baseline VALUES ('alshned','bristol',0)`;
  yield* projectSearchRows(sql`inventory.vehicle v`);
  yield* publishFacetCounts;
  const check = Schema.decodeUnknownSync(Schema.Tuple([Schema.Struct({ ok: Schema.Boolean })]));
  const testState = (rows: readonly unknown[]) => assert.equal(check(rows)[0].ok, true);
  assert.equal(
    (yield* reconcileCensusInventory(census, claim).pipe(Effect.result))._tag,
    "Failure",
  );
  const outsideYard = { ...census, yards: [] };
  assert.equal(
    (yield* sql.withTransaction(reconcileCensusInventory(outsideYard, claim)).pipe(Effect.result))
      ._tag,
    "Failure",
  );
  yield* sql
    .withTransaction(
      Effect.gen(function* () {
        yield* reconcileCensusInventory(census, claim);

        return yield* Effect.fail("exercise rollback after all inventory and search writes");
      }),
    )
    .pipe(Effect.result);
  testState(
    yield* sql`SELECT ((SELECT count(*) FROM inventory.vehicle)=9 AND (SELECT sum(vehicles) FROM search.facet_count)=9 AND (SELECT count(*) FROM inventory.vehicle_departure)=10 AND (SELECT name FROM inventory.yard WHERE source='alshned' AND code='bristol')='Fixture') AS ok`,
  );

  const first = yield* sql.withTransaction(reconcileCensusInventory(census, claim));
  assert.deepEqual(first, {
    upserted: 6,
    restored: 1,
    markedMissing: 1,
    deleted: 1,
    retiredMirrors: 1,
    projected: 8,
  });
  testState(
    yield* sql`SELECT bool_and(source='alshned' AND location_code='bristol' AND first_seen_at=10 AND observed_arrival_at=11 AND first_sighting='yard_backfill' AND last_seen_at=${claim} AND make='Ford' AND missing_run_count=0) AS ok FROM inventory.vehicle WHERE vin IN ('lower','retired','transfer')`,
  );
  testState(
    yield* sql`SELECT bool_and(source='pyp' AND make='Toyota' AND last_seen_at=${claim} AND missing_since_at IS NULL) AS ok FROM inventory.vehicle WHERE vin IN ('high','restored')`,
  );
  testState(
    yield* sql`SELECT bool_and(first_seen_at=${claim} AND observed_arrival_at=${claim} AND first_sighting='arrival') AS ok FROM inventory.vehicle WHERE vin IN ('new','expired')`,
  );
  testState(
    yield* sql`SELECT first_seen_at=3 AND first_sighting='yard_backfill' AND observed_arrival_at IS NULL AS ok FROM inventory.vehicle WHERE vin='relist'`,
  );
  testState(
    yield* sql`SELECT count(*)=0 AS ok FROM inventory.vehicle WHERE vin IN ('delete','mirror','observed-only')`,
  );
  testState(
    yield* sql`SELECT string_agg(vin||'/'||first_seen_at||'/'||recorded_at,',' ORDER BY vin,first_seen_at) = ${"delete/10/1,expired/3/1,first-miss/10/" + claim + ",mirror/10/1,relist/4/1"} AS ok FROM inventory.vehicle_departure`,
  );
  testState(
    yield* sql`SELECT missing_since_at IS NULL AND last_seen_at=20 AS ok FROM inventory.vehicle WHERE vin='untouched'`,
  );
  testState(
    yield* sql`SELECT card->>'isMissing'='true' AND card->>'missingRunCount'='1' AS ok FROM search.vehicle WHERE vin='first-miss'`,
  );
  testState(
    yield* sql`SELECT NOT EXISTS (SELECT source,location_code,make,vehicles FROM search.facet_count EXCEPT SELECT source,location_code,make,count(*) FROM search.vehicle GROUP BY source,location_code,make) AND (SELECT sum(vehicles) FROM search.facet_count)=(SELECT count(*) FROM inventory.vehicle) AS ok`,
  );

  // A later day reuses every live public card except the absent listing; exactly three days deletes it.
  const next = yield* sql.withTransaction(reconcileCensusInventory(census, claim + day));
  assert.deepEqual(next, {
    upserted: 0,
    restored: 0,
    markedMissing: 1,
    deleted: 0,
    retiredMirrors: 0,
    projected: 1,
  });
  assert.equal(
    (yield* sql.withTransaction(reconcileCensusInventory(census, claim)).pipe(Effect.result))._tag,
    "Failure",
  );
  const end = yield* sql.withTransaction(reconcileCensusInventory(census, claim + 3 * day));
  assert.deepEqual(end, {
    upserted: 0,
    restored: 0,
    markedMissing: 0,
    deleted: 1,
    retiredMirrors: 0,
    projected: 0,
  });
  testState(
    yield* sql`SELECT count(*)=1 AND min(recorded_at)=${claim} AS ok FROM inventory.vehicle_departure WHERE vin='first-miss'`,
  );
  yield* sql`DELETE FROM inventory.yard_arrival_baseline`;

  const backfill = {
    ...census,
    vehicles: [...census.vehicles, vehicle("backfill")],
    observedVins: [...census.observedVins, "backfill"],
  };

  yield* sql.withTransaction(reconcileCensusInventory(backfill, claim + 4 * day));
  testState(
    yield* sql`SELECT first_sighting='yard_backfill' AND observed_arrival_at IS NULL AS ok FROM inventory.vehicle WHERE vin='backfill'`,
  );
  testState(
    yield* sql`SELECT established_at=${claim + 4 * day} AS ok FROM inventory.yard_arrival_baseline WHERE source='alshned' AND location_code='bristol'`,
  );
});

const socket = process.env.TEST_PG_SOCKET,
  user = process.env.USER;

if (!socket?.startsWith("/tmp/jyi-postgres.") || !user)
  throw new Error("Use the isolated check:bristol-publication launcher.");

await Effect.runPromise(
  verify.pipe(
    Effect.provide(
      PgClient.layer({
        url: Redacted.make(
          "postgresql://" + user + "@localhost/postgres?host=" + encodeURIComponent(socket),
        ),
        maxConnections: 1,
        prepare: false,
      }),
    ),
  ),
);

console.log(
  "Verified Bristol VIN ownership, relists, observation, grace, rollback, scoped facets and backfill.",
);
