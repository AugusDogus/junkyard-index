import { strict as assert } from "node:assert";
import { PgClient } from "@effect/sql-pg";
import { Effect, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { seedPullapartAccepted } from "../src/pullapart/accepted-baseline.ts";
import { loadPullapartCache } from "../src/pullapart/cache.ts";
import {
  preparePullapartPublication,
  publishPullapart,
  stagePullapartYard,
} from "../src/pullapart/publish.ts";
import { previousSourceYardCounts } from "../src/publication/source.ts";
import { projectSearchRows, publishFacetCounts } from "../src/search/publish.ts";
import {
  baselineFixture,
  fixtureRun,
  publicationFixtures,
  vehicle,
} from "./pullapart-publication-fixture.ts";

const mustReject = <A, E, R>(task: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    assert.equal((yield* task.pipe(Effect.result))._tag, "Failure");
  });

const program = Effect.gen(function* () {
  const run = fixtureRun("2026-11-29");
  const sql = yield* SqlClient.SqlClient;
  const { proof, bytes, blob, sha } = baselineFixture(run);

  const seed = (data: typeof proof, digest?: string) =>
    seedPullapartAccepted(bytes(data), digest ?? sha(bytes(data)), (path) => {
      assert.ok(
        data.chunks.some((entry) => entry.path === path),
        "read a checkpoint-state object as inventory",
      );

      return Effect.succeed(blob);
    });

  const { manifest, artifacts, load } = publicationFixtures(run);
  const prep = () => preparePullapartPublication(run, manifest, load);
  const ok = (rows: readonly { readonly ok: unknown }[]) => assert.equal(rows[0]?.ok, true);

  yield* mustReject(prep());
  yield* mustReject(seed(proof, "0".repeat(64)));
  yield* mustReject(seed({ ...proof, uniqueVehicles: 0 }));
  yield* mustReject(seed({ ...proof, snapshotChunks: [] }));
  yield* mustReject(seed({ ...proof, yardChecks: proof.yardChecks.slice(1) }));
  yield* mustReject(seed({ ...proof, uniqueVehicles: 3 }));
  yield* mustReject(
    seed({ ...proof, chunks: proof.chunks.map((c) => ({ ...c, sha256: "0".repeat(64) })) }),
  );

  for (const path of [
    "ingestion-runs/another-run/pullapart/chunk.json-AbCd1234.gz",
    "ingestion-runs/legacy-test/pullapart/chunk.json-../escape.gz",
  ]) {
    yield* mustReject(
      seed({ ...proof, snapshotChunks: [path], chunks: [{ path, sha256: sha(blob) }] }),
    );
  }

  yield* seed(proof);
  yield* seed(proof);
  yield* mustReject(seed({ ...proof, sourceRunId: "different" }));
  assert.equal(
    (yield* previousSourceYardCounts("pullapart")).find((v) => v.code === "3")?.accepted,
    1,
  );

  yield* sql`INSERT INTO inventory.publication_bootstrap VALUES(true,repeat('a',64),12,0,0,0)`;
  yield* sql`INSERT INTO inventory.yard(source,code,name,city,state,updated_at)
    SELECT source,code,'Fixture','Akron','OH',1 FROM (VALUES ('pullapart','3'),('pullapart','4'),('row52','other')) j(source,code)`;
  yield* sql`INSERT INTO inventory.vehicle(vin,source,location_code,year,make,model,location_name,state,state_abbr,lat,lng,first_seen_at,first_sighting,last_seen_at,missing_since_at,missing_run_count)
    SELECT vin,source,code,2004,'Ford','Focus','Fixture','Ohio','OH',41,-81,2,'yard_backfill',3,missing,CASE WHEN missing IS NULL THEN 0 ELSE 1 END
    FROM (VALUES ('3-00002','row52','other',NULL::bigint),('3-00004','pullapart','4',NULL),('gone','pullapart','3',NULL),('expired','pullapart','3',10)) j(vin,source,code,missing)`;
  yield* sql`INSERT INTO inventory.vehicle(vin,source,location_code,year,make,model,source_make,source_model,color,stock_number,engine,trim,transmission,available_date,location_name,location_city,state,state_abbr,lat,lng,details_url,row,first_seen_at,first_sighting,last_seen_at,missing_run_count)
    VALUES('3-00007','pullapart','3',2004,'Ford','Focus','Ford','Focus','Red','7','2.0L','SE','Automatic','2026-11-29T00:00:00Z','Pull-A-Part 3','Akron','Ohio','OH',41,-81,'https://example.invalid/inventory','A',2,'arrival',3,0)`;
  yield* sql`INSERT INTO inventory.vehicle_departure VALUES('3-00003','pullapart','3',2004,'Ford','Focus',NULL,1,'arrival',${run.startedAt - 1000},${run.startedAt - 1000})`;
  yield* sql`INSERT INTO inventory.yard_arrival_baseline VALUES('pullapart','3',1)`;
  yield* projectSearchRows(sql`inventory.vehicle v`);
  yield* publishFacetCounts;
  yield* mustReject(preparePullapartPublication(run, manifest.slice(1), load));
  const opened = yield* prep();
  const [first] = manifest;
  assert.ok(first);
  const firstYard = yield* load(first);
  yield* mustReject(
    stagePullapartYard(opened, firstYard.yard, { ...firstYard.closure, makeIds: [2, 3] }),
  );
  yield* mustReject(
    stagePullapartYard(opened, firstYard.yard, {
      ...firstYard.closure,
      vehicles: firstYard.closure.vehicles.toReversed(),
    }),
  );
  yield* mustReject(publishPullapart(opened));

  for (const entry of manifest.toReversed()) {
    const v = yield* load(entry);
    yield* stagePullapartYard(opened, v.yard, v.closure);
  }

  yield* stagePullapartYard(opened, firstYard.yard, firstYard.closure);
  ok(
    yield* sql<{
      ok: boolean;
    }>`SELECT count(*)=5 AND max(last_seen_at)=3 AS ok FROM inventory.vehicle`,
  );
  ok(yield* sql<{ ok: boolean }>`SELECT count(*)=5 AS ok FROM search.vehicle`);

  const result = yield* publishPullapart(opened);

  assert.deepEqual(
    yield* sql`SELECT v.last_seen_at::float8 AS listed, o.observed_at::float8 AS observed
      FROM inventory.vehicle v JOIN inventory.vehicle_observation o USING(vin) WHERE v.vin='3-00007'`,
    [{ listed: 3, observed: result.committedAt }],
  );

  const unique = new Set(
    [...artifacts.values()].flatMap((x) => x.closure.vehicles.map((v) => v.vin)),
  ).size;

  assert.equal(result.accepted, unique);
  assert.equal(result.yards, 35);
  assert.equal(result.observed, unique);
  assert.deepEqual(yield* publishPullapart(yield* prep()), result);
  ok(
    yield* sql<{
      ok: boolean;
    }>`SELECT count(*)=2 AND bool_and(source='pullapart' AND location_code='3' AND first_sighting='arrival') AND bool_and(stock_number IN ('0','1')) AS ok
    FROM inventory.vehicle WHERE vin IN ('3-00000','3-00001')`,
  );
  ok(
    yield* sql<{
      ok: boolean;
    }>`SELECT location_code='3' AND first_seen_at=2 AND last_seen_at=${result.committedAt} AND missing_since_at IS NULL AS ok FROM inventory.vehicle WHERE vin='3-00004'`,
  );
  ok(
    yield* sql<{
      ok: boolean;
    }>`SELECT source='row52' AND location_code='other' AS ok FROM inventory.vehicle WHERE vin='3-00002'`,
  );
  ok(
    yield* sql<{
      ok: boolean;
    }>`SELECT first_seen_at=1 AND first_sighting='arrival' AS ok FROM inventory.vehicle WHERE vin='3-00003'`,
  );
  ok(
    yield* sql<{ ok: boolean }>`SELECT count(*)=0 AS ok FROM inventory.vehicle WHERE vin='expired'`,
  );
  ok(
    yield* sql<{
      ok: boolean;
    }>`SELECT missing_since_at IS NOT NULL AND missing_run_count=1 AS ok FROM inventory.vehicle WHERE vin='gone'`,
  );
  ok(
    yield* sql<{
      ok: boolean;
    }>`SELECT accepted=0 AND observed=0 AS ok FROM inventory.source_census_published_yard WHERE source='pullapart' AND code='43'`,
  );
  ok(
    yield* sql<{
      ok: boolean;
    }>`SELECT (SELECT count(*) FROM inventory.vehicle)=(SELECT count(*) FROM search.vehicle)
    AND (SELECT count(*) FROM search.vehicle)=(SELECT sum(vehicles) FROM search.facet_count) AS ok`,
  );
  ok(
    yield* sql<{
      ok: boolean;
    }>`SELECT model='Focus' AND source_make='Ford' AND source_model='Focus' AS ok FROM inventory.vehicle WHERE vin='3-00001'`,
  );
  const candidate = vehicle(3, 1);

  const row = {
    vinID: 1,
    ticketID: 1,
    lineID: 1,
    locID: 3,
    locName: "Fixture",
    makeID: 1,
    makeName: "Ford",
    modelID: 1,
    modelName: "Focus",
    modelYear: 2004,
    row: "A",
    vin: candidate.vin,
    dateYardOn: null,
    vinDecodedId: null,
    extendedInfo: null,
  };

  const cached = yield* loadPullapartCache([row, { ...row, vin: "3-00002" }]);
  assert.equal(cached.length, 1);
  assert.equal(cached[0]?.vin, candidate.vin);
  assert.equal(cached[0]?.color, "Red");
  yield* seed(proof);
  yield* sql`DELETE FROM inventory.source_census_baseline WHERE source='pullapart'`;
  yield* mustReject(seed(proof));
  assert.equal(
    (yield* previousSourceYardCounts("pullapart")).find((y) => y.code === "43")?.accepted,
    0,
  );

  yield* Effect.logInfo("Verified Pull-A-Part publication", {
    yards: result.yards,
    accepted: result.accepted,
    observed: result.observed,
    checksum: result.digest,
  });
});

const socket = process.env.TEST_PG_SOCKET;

if (!socket || !process.env.USER)
  throw new Error(
    "Start the disposable PostgreSQL fixture before verifying Pull-A-Part publication.",
  );

await Effect.runPromise(
  program.pipe(
    Effect.provide(
      PgClient.layer({
        url: Redacted.make(
          "postgresql://" + process.env.USER + "@localhost/postgres?host=" + socket,
        ),
        maxConnections: 1,
        prepare: false,
      }),
    ),
  ),
);
