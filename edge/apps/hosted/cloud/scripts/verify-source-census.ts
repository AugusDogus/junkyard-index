import assert from "node:assert/strict";
import { PgClient } from "@effect/sql-pg";
import { Config, Effect, Redacted, Result, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { refreshVinTaxonomy } from "../src/publication/refresh-vin-taxonomy.ts";
import { parseVinTaxonomyCapture } from "../src/publication/vin-taxonomy-capture.ts";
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

const decodedVin = "1FTPW14596K123456";

const vehicle = (i: number): CensusVehicle => ({
  source: "pyp",
  year: i === 2 ? 2006 : 2000,
  make: "Ford",
  model: "Focus",
  vin: i === 2 ? decodedVin : "VIN" + String(i).padStart(5, "0"),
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
  const r = yield* publishSourceCensus(id);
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

  const snapshot = [
    { source: "pyp", indexVersion: 12 },
    {
      vin: decodedVin,
      year: 2006,
      pattern: "v2:1FTPW1456K:2006",
      updatedAt: start,
      data: { make: "Ford", model: "F-150", year: 2006, trim: "XLT" },
    },
  ]
    .map((row) => JSON.stringify(row))
    .join("\n");

  const taxonomy = yield* parseVinTaxonomyCapture(snapshot);

  const storedTaxonomy = sql`SELECT v.model,v.source_model,v.trim,s.card->>'model' AS indexed_model,
    s.card->>'trim' AS indexed_trim FROM inventory.vehicle v JOIN search.vehicle s USING(vin)
    WHERE v.vin=${decodedVin}`;

  yield* sql`ALTER TABLE search.facet_count ADD CONSTRAINT late_taxonomy_failure CHECK (source<>'pyp') NOT VALID`;
  assert(Result.isFailure(yield* Effect.result(refreshVinTaxonomy(taxonomy))));
  assert.deepEqual(yield* sql`SELECT pattern FROM inventory.vin_decode_cache`, []);
  assert.deepEqual(yield* storedTaxonomy, [
    {
      model: "Focus",
      source_model: "Focus",
      trim: null,
      indexed_model: "Focus",
      indexed_trim: null,
    },
  ]);
  yield* sql`ALTER TABLE search.facet_count DROP CONSTRAINT late_taxonomy_failure`;
  assert.deepEqual(yield* refreshVinTaxonomy(taxonomy), {
    source: "pyp",
    cacheWritten: 1,
    checked: 1,
    changed: 1,
    yards: 1,
  });
  assert.deepEqual(yield* refreshVinTaxonomy(taxonomy), {
    source: "pyp",
    cacheWritten: 0,
    checked: 1,
    changed: 0,
    yards: 0,
  });
  assert.deepEqual(yield* storedTaxonomy, [
    {
      model: "F-150",
      source_model: "Focus",
      trim: "XLT",
      indexed_model: "F-150",
      indexed_trim: "XLT",
    },
  ]);
  assert.deepEqual(yield* publishSourceCensus(id), r);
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
