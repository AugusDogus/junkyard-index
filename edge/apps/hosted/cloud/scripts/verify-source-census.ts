import assert from "node:assert/strict";
import { PgClient } from "@effect/sql-pg";
import { Config, Effect, Redacted, Result, Schema } from "effect";
import { reconcileCensusYards } from "../src/publication/yard-pages.ts";
import { SqlClient } from "effect/sql";
import type {
  CensusPart,
  CensusPlan,
  CensusVehicle,
  CensusYard,
} from "../src/publication/contracts.ts";
import {
  censusPartDigest,
  seedSourceCensusBaseline,
  openSourceCensus,
  stageSourceCensusPart,
  publishSourceCensus,
  readSourceCensusPlan,
  previousSourceYardCounts,
  previousSourceCensus,
  scopedSourcePrior,
} from "../src/publication/source.ts";

import {
  seedYardDirectory,
  readDirectoryFixture,
  verifyDirectoryFixture,
} from "./published-yard-directory.ts";
import {
  DirectoryReconciliation,
  reconcileAcceptedYardDirectory,
} from "../src/publication/reconcile-directory.ts";

const start = Date.parse("2026-08-11T09:00:00Z");

const id = {
  source: "pyp",
  day: "2026-08-11",
  runId: "fixture-run",
  closureSha256: "c".repeat(64),
} as const;

const yard = (code: string): CensusYard => ({
  source: "pyp",
  code,
  name: code,
  operator: null,
  address: null,
  city: "Dayton",
  state: "OH",
  postalCode: null,
  lat: null,
  lng: null,
  websiteUrl: null,
  phone: null,
  email: null,
});

const vehicle = (i: number): CensusVehicle => ({
  source: "pyp",
  year: 2000,
  make: "Ford",
  model: "Focus",
  vin: "VIN" + String(i).padStart(5, "0"),
  locationCode: i % 2 === 0 ? "A" : "B",
  locationName: i % 2 === 0 ? "A" : "B",
  locationCity: "Dayton",
  state: "Ohio",
  stateAbbr: "OH",
  lat: 40,
  lng: -80,
  color: null,
  stockNumber: null,
  imageUrl: null,
  detailsUrl: null,
  partsUrl: null,
  pricesUrl: null,
  section: null,
  row: null,
  space: null,
  engine: null,
  trim: null,
  transmission: null,
  availableDate: i === 0 ? "2026-08-10" : null,
});

const parts: CensusPart[] = Array.from({ length: 5 }, (_, ordinal) => {
  const vehicles = Array.from({ length: 1000 }, (_, i) => vehicle(ordinal * 1000 + i));

  return {
    ordinal,
    yards: ordinal === 0 ? [yard("A"), yard("B"), yard("empty")] : [],
    vehicles,
    observed: vehicles.map((v) => ({ vin: v.vin, locationCode: v.locationCode })),
    raw: 1000,
    processed: 1000,
    rejected: 0,
  };
});

const duplicate = { ...vehicle(0), locationCode: "B", locationName: "B" };

parts.push({
  ordinal: 5,
  yards: [],
  vehicles: [duplicate],
  observed: [{ vin: duplicate.vin, locationCode: "B" }],
  raw: 1,
  processed: 1,
  rejected: 0,
});

const [firstPart, ...remainingParts] = parts;

assert(firstPart);

const plan: CensusPlan = {
  ...id,
  startedAt: start,
  ordinaryClock: { commitStartedAt: start + 1000, publishedAt: start + 2000 },
  parts: [censusPartDigest(firstPart), ...remainingParts.map(censusPartDigest)],
  priorAccepted: 5000,
  yards: [
    { code: "A", disposition: "accepted" },
    { code: "B", disposition: "accepted" },
    { code: "empty", disposition: "accepted" },
    { code: "sealed", disposition: "preserved" },
  ],
  expected: { raw: 5001, processed: 5001, rejected: 0, unique: 5000 },
};

const verifyHollanderObservationClocks = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const source = "hollanderstores";
  const location = { ...yard("42"), source } satisfies CensusYard;

  yield* seedSourceCensusBaseline({
    source,
    runId: "previous-hollanderstores",
    publishedAt: start - 1,
    accepted: 3,
    sha256: "5".repeat(64),
    yards: [{ code: location.code, accepted: 3 }],
  });

  for (const [index, day] of ["2026-08-11", "2026-08-12"].entries()) {
    const vehicles = (index === 0 ? [0, 1, 2] : [0, 1]).map((n) => ({
      ...vehicle(n),
      vin: "HOL" + n,
      source: location.source,
      locationCode: location.code,
      locationName: location.name,
      color: index === 1 && n === 1 ? "Red" : null,
    }));

    const part: CensusPart = {
      vehicles,
      yards: [location],
      observed: [0, 1, 2].map((n) => ({ vin: "HOL" + n, locationCode: location.code })),
      ordinal: 0,
      raw: vehicles.length,
      processed: vehicles.length,
      rejected: 0,
    };

    const claim = start + index * 86_400_000;

    const identity = {
      source: location.source,
      day,
      runId: "hollanderstores-" + day,
      closureSha256: String(index + 6).repeat(64),
    };

    const plan: CensusPlan = {
      ...identity,
      startedAt: claim,
      priorAccepted: 3,
      parts: [censusPartDigest(part)],
      yards: [{ code: location.code, disposition: "accepted" }],
      expected: {
        raw: vehicles.length,
        processed: vehicles.length,
        rejected: 0,
        unique: vehicles.length,
      },
    };

    yield* openSourceCensus(plan);
    yield* stageSourceCensusPart(identity, part);
    yield* sql.withTransaction(reconcileCensusYards(plan, claim));
  }

  const second = start + 86_400_000;
  assert.deepEqual(
    yield* sql`SELECT v.vin,v.last_seen_at::float8 AS seen,o.observed_at::float8 AS observed
    FROM inventory.vehicle v LEFT JOIN inventory.vehicle_observation o USING(vin)
    WHERE v.source='hollanderstores' ORDER BY vin`,
    [
      { vin: "HOL0", seen: start, observed: second },
      { vin: "HOL1", seen: second, observed: null },
      { vin: "HOL2", seen: second, observed: null },
    ],
  );
  assert(
    Result.isFailure(
      yield* Effect.result(
        sql`UPDATE inventory.vehicle SET last_seen_at=${start} WHERE vin='HOL0'`,
      ),
    ),
  );
});

const verify = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO inventory.publication_bootstrap VALUES(true,repeat('b',64),12,0,0,0)`;
  assert(Result.isFailure(yield* Effect.result(openSourceCensus(plan))));
  yield* seedSourceCensusBaseline({
    source: "pyp",
    runId: "legacy",
    publishedAt: start - 86400000,
    accepted: 5000,
    sha256: "b".repeat(64),
    yards: [
      { code: "A", accepted: 2500 },
      { code: "B", accepted: 2500 },
    ],
  });
  assert.equal((yield* previousSourceCensus("pyp")).accepted, 5000);
  assert.equal(yield* scopedSourcePrior("pyp", plan.yards), 5000);
  yield* openSourceCensus(plan);
  assert.deepEqual(yield* readSourceCensusPlan(id), plan);
  assert(
    Result.isFailure(yield* Effect.result(openSourceCensus({ ...plan, priorAccepted: 4999 }))),
  );

  for (const part of remainingParts.toReversed()) yield* stageSourceCensusPart(id, part);
  assert(Result.isFailure(yield* Effect.result(publishSourceCensus(id))));
  assert.deepEqual(yield* sql`SELECT vin FROM inventory.vehicle`, []);
  assert(
    Result.isFailure(yield* Effect.result(stageSourceCensusPart(id, { ...firstPart, raw: 0 }))),
  );
  yield* stageSourceCensusPart(id, firstPart);
  yield* stageSourceCensusPart(id, firstPart);
  // Fail at facet refresh after projecting the inventory, then retry exactly the same staged pages.
  yield* sql`ALTER TABLE search.facet_count ADD CONSTRAINT fixture_late_failure CHECK (source<>'pyp')`;
  assert(Result.isFailure(yield* Effect.result(publishSourceCensus(id))));
  assert.deepEqual(
    yield* sql`SELECT (SELECT count(*) FROM inventory.vehicle)::integer AS inventory,(SELECT count(*) FROM search.vehicle)::integer AS projected,(SELECT count(*) FROM inventory.crawl_publication)::integer AS published`,
    [{ inventory: 0, projected: 0, published: 0 }],
  );
  yield* sql`ALTER TABLE search.facet_count DROP CONSTRAINT fixture_late_failure`;
  yield* seedYardDirectory(start - 86400000);

  const [bootstrap] = yield* Schema.decodeUnknownEffect(
    Schema.Tuple([Schema.Struct({ inputs: Schema.Json })]),
  )(yield* sql`SELECT inputs FROM inventory.native_yard_directory`);

  const opening = yield* readDirectoryFixture;
  assert.deepEqual(opening.statuses, [200, 404, 404, 404]);
  assert.deepEqual(opening.entries, []);
  yield* sql`ALTER TABLE inventory.native_yard_context ADD CONSTRAINT fixture_late_directory CHECK(code<>'B')`;
  assert(Result.isFailure(yield* Effect.result(publishSourceCensus(id))));
  assert.deepEqual(yield* readDirectoryFixture, opening);
  assert.deepEqual(yield* sql`SELECT count(*)::int n FROM inventory.crawl_publication`, [{ n: 0 }]);
  yield* sql`ALTER TABLE inventory.native_yard_context DROP CONSTRAINT fixture_late_directory`;
  yield* sql`INSERT INTO inventory.yard(source,code,name,city,state,updated_at)
    VALUES('pullapart','certificate-fault','Certificate fault','Dayton','OH',0)`;
  yield* sql`INSERT INTO search.facet_count(source,location_code,service,make,make_aliases,year,color,vehicles)
    VALUES('pullapart','certificate-fault','self-service','Ford',ARRAY['Ford'],2000,NULL,1)`;
  assert(Result.isFailure(yield* Effect.result(publishSourceCensus(id))));
  assert.deepEqual(yield* sql`SELECT count(*)::int n FROM inventory.crawl_publication`, [{ n: 0 }]);
  assert.deepEqual(yield* sql`SELECT valid FROM search.default_count_receipt`, [{ valid: false }]);
  yield* sql`DELETE FROM search.facet_count WHERE location_code='certificate-fault'`;
  yield* sql`DELETE FROM inventory.yard WHERE code='certificate-fault'`;
  const r = yield* publishSourceCensus(id);
  assert.deepEqual(yield* sql`SELECT valid FROM search.default_count_receipt`, [{ valid: true }]);
  const closing = yield* readDirectoryFixture;
  assert(plan.ordinaryClock);
  verifyDirectoryFixture(closing, plan.ordinaryClock.commitStartedAt);
  assert.deepEqual(
    yield* sql`SELECT code,disposition,accepted FROM inventory.source_census_published_yard WHERE code IN ('empty','sealed') ORDER BY code`,
    [
      { code: "empty", disposition: "accepted", accepted: 0 },
      { code: "sealed", disposition: "preserved", accepted: 0 },
    ],
  );
  assert.deepEqual(yield* sql`SELECT sum(vehicles)::integer AS n FROM search.facet_count`, [
    { n: 5000 },
  ]);
  assert.deepEqual(
    yield* sql`SELECT count(*)::integer AS n FROM inventory.vehicle WHERE first_sighting='yard_backfill'`,
    [{ n: 5000 }],
  );
  assert.equal(r.accepted, 5000);
  assert.equal(r.observed, 5000);
  assert.equal(r.yards, 3);
  assert.deepEqual(yield* publishSourceCensus(id), r);
  assert.deepEqual(yield* readDirectoryFixture, closing);
  const counts = yield* sql<{ n: number }>`SELECT count(*)::integer AS n FROM search.vehicle`;
  assert.equal(counts[0]?.n, 5000);
  assert.deepEqual(yield* previousSourceYardCounts("pyp"), [
    { code: "A", accepted: 2500 },
    { code: "B", accepted: 2500 },
    { code: "empty", accepted: 0 },
  ]);
  assert.deepEqual(
    yield* sql`SELECT location_code,first_sighting,observed_arrival_at FROM inventory.vehicle WHERE vin='VIN00000'`,
    [{ location_code: "A", first_sighting: "yard_backfill", observed_arrival_at: null }],
  );
  assert.deepEqual(yield* sql`SELECT count(*)::integer AS n FROM inventory.source_census_vehicle`, [
    { n: 0 },
  ]);

  // Reproduce a receipt committed before the directory projector was deployed.
  const ordinaryClock = { commitStartedAt: start + 1000, publishedAt: start + 2000 };
  yield* sql`UPDATE inventory.source_census SET plan=plan || ${JSON.stringify({ ordinaryClock })}::jsonb
    WHERE source=${id.source} AND day=${id.day}::date AND run_id=${id.runId}`;
  yield* sql`DELETE FROM inventory.native_yard_context`;
  yield* sql`UPDATE inventory.native_yard_directory SET
    inputs=${JSON.stringify(bootstrap.inputs)}::jsonb, committed_at=NULL,taxonomy=NULL,catalog=NULL`;
  const proof = yield* Schema.decodeUnknownEffect(DirectoryReconciliation)({ identity: id, parts });

  const damaged = yield* Schema.decodeUnknownEffect(DirectoryReconciliation)({
    identity: id,
    parts: [{ ...firstPart, observed: [] }, ...remainingParts],
  });

  assert(Result.isFailure(yield* Effect.result(reconcileAcceptedYardDirectory(damaged))));
  yield* sql`UPDATE inventory.vehicle SET location_code=CASE location_code WHEN 'A' THEN 'B' ELSE 'A' END
    WHERE vin IN ('VIN00000','VIN00001')`;
  assert(Result.isFailure(yield* Effect.result(reconcileAcceptedYardDirectory(proof))));
  yield* sql`UPDATE inventory.vehicle SET location_code=CASE location_code WHEN 'A' THEN 'B' ELSE 'A' END
    WHERE vin IN ('VIN00000','VIN00001')`;
  const applied = yield* reconcileAcceptedYardDirectory(proof);
  assert.equal(applied.vehicles, 5000);
  const repaired = yield* readDirectoryFixture;
  verifyDirectoryFixture(repaired, ordinaryClock.commitStartedAt);
  const revision = yield* sql`SELECT xmin::text FROM inventory.native_yard_directory`;

  assert.deepEqual(yield* reconcileAcceptedYardDirectory(proof), applied);
  assert.deepEqual(yield* readDirectoryFixture, repaired);
  assert.deepEqual(yield* sql`SELECT xmin::text FROM inventory.native_yard_directory`, revision);
  yield* sql`UPDATE inventory.native_yard_directory SET committed_at=${r.committedAt + 1}`;
  assert(Result.isFailure(yield* Effect.result(reconcileAcceptedYardDirectory(proof))));
  assert.deepEqual(yield* readDirectoryFixture, repaired);
  yield* sql`UPDATE inventory.native_yard_directory SET committed_at=${r.committedAt}`;

  const dayMs = 86_400_000;
  // Seed a previously missing vehicle whose grace period ends just after the next claim.
  const missingSince = start - 2 * dayMs + 120_000;
  yield* sql`INSERT INTO inventory.vehicle SELECT (jsonb_populate_record(v,
    jsonb_build_object('vin','ABSENT','first_seen_at',${missingSince - dayMs}::bigint,
      'last_seen_at',${missingSince - dayMs}::bigint,'missing_since_at',${missingSince}::bigint,'missing_run_count',3))).*
    FROM inventory.vehicle v WHERE vin='VIN00001'`;

  for (const [index, day] of ["2026-08-12", "2026-08-13"].entries()) {
    const startedAt = start + (index + 1) * dayMs;
    const ordinaryClock = { commitStartedAt: startedAt + 1000, publishedAt: startedAt + 2000 };
    const identity = { ...id, day, runId: day, closureSha256: String(index + 1).repeat(64) };
    yield* openSourceCensus({ ...plan, ...identity, startedAt, ordinaryClock });

    for (const part of parts) yield* stageSourceCensusPart(identity, part);
    const receipt = yield* publishSourceCensus(identity);
    assert.deepEqual(yield* publishSourceCensus(identity), receipt);
    assert(receipt.committedAt > ordinaryClock.publishedAt);
    assert.deepEqual(
      yield* sql`SELECT v.last_seen_at::float8 AS listed, o.observed_at::float8 AS observed
        FROM inventory.vehicle v JOIN inventory.vehicle_observation o USING(vin) WHERE v.vin='VIN00001'`,
      [{ listed: start + 1000, observed: ordinaryClock.commitStartedAt }],
    );
    assert.equal((yield* previousSourceCensus("pyp")).publishedAt, ordinaryClock.publishedAt);
    assert.deepEqual(
      yield* sql`SELECT missing_run_count FROM inventory.vehicle WHERE vin='ABSENT'`,
      index === 0 ? [{ missing_run_count: 4 }] : [],
    );
    assert.deepEqual(
      yield* sql`SELECT vin FROM search.vehicle WHERE vin='ABSENT'`,
      index === 0 ? [{ vin: "ABSENT" }] : [],
    );
  }

  yield* verifyHollanderObservationClocks;
  yield* Effect.logInfo(
    "Verified 5,000 first-owner VINs, 5,000 search projections, out-of-order pages, idempotence, empty/preserved yards and rollback.",
  );
});

await Effect.runPromise(
  Effect.gen(function* () {
    const path = yield* Config.String("TEST_PG_SOCKET").pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(
          Schema.String.check(Schema.isPattern(/^\/tmp\/jyi-postgres\.[a-zA-Z0-9]+$/u)),
        ),
      ),
    );

    yield* verify.pipe(
      Effect.provide(
        PgClient.layer({
          url: Redacted.make(
            "postgresql://" +
              (yield* Config.String("USER")) +
              "@localhost/postgres?host=" +
              encodeURIComponent(path),
          ),
          prepare: false,
          maxConnections: 1,
        }),
      ),
    );
  }),
);
