import assert from "node:assert/strict";
import { PgClient } from "@effect/sql-pg";
import { censusDigest } from "@junkyard-index/crawlers/bristol-archive";
import { Effect, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { publishBristol } from "../src/bristol/publish.ts";
import { ALSHNED_YARD } from "@junkyard-index/crawlers/alshned";

const vins = Array.from({ length: 13 }, (_, i) => String(i + 1).padStart(17, "0"));

const vehicles = vins.map((vin, i) => ({
  source: ALSHNED_YARD.source,
  vin,
  year: 2000,
  make: "Ford",
  model: "Focus",
  stockNumber: null,
  color: null,
  imageUrl: null,
  availableDate: null,
  locationCode: ALSHNED_YARD.code,
  locationName: ALSHNED_YARD.name,
  locationCity: ALSHNED_YARD.city,
  state: "Pennsylvania",
  stateAbbr: ALSHNED_YARD.state,
  lat: ALSHNED_YARD.lat,
  lng: ALSHNED_YARD.lng,
  detailsUrl: "https://alshnedauto.com/products/donor-vehicle-fixture-" + i,
  section: null,
  row: null,
  space: null,
  partsUrl: null,
  pricesUrl: null,
  engine: null,
  transmission: null,
  trim: null,
}));

const closed = {
  vehicles,
  observedVins: vins,
  yards: [ALSHNED_YARD],
  accounting: {
    recordsProcessed: 13,
    duplicateVehicles: 0,
    recordsExcluded: 0,
    recordsRejected: 0,
  },
};

const digest = censusDigest(closed);
const raw = JSON.stringify(closed);
const run = (day: string) => ({ day, startedAt: Date.parse(day + "T09:00:00Z"), digest });

const program = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO inventory.yard(source,code,name,city,state,updated_at) VALUES('alshned','bristol','Fixture','Bristol','PA',0)`;
  yield* sql`INSERT INTO inventory.publication_bootstrap VALUES(true,repeat('a',64),12,0,0,0)`;
  yield* sql`INSERT INTO inventory.accepted_census_baseline VALUES('alshned','bristol','parent','child',1,26,repeat('b',64))`;
  const first = run("2020-01-02");
  yield* sql`CREATE FUNCTION inventory.fixture_reject_receipt() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN RAISE EXCEPTION 'fixture: receipt failure'; END$$`;
  yield* sql`CREATE TRIGGER reject_receipt BEFORE INSERT ON inventory.crawl_publication FOR EACH ROW EXECUTE FUNCTION inventory.fixture_reject_receipt()`;
  assert.equal(yield* Effect.isFailure(publishBristol(first, raw)), true);

  const [empty] =
    yield* sql`SELECT (SELECT count(*) FROM inventory.vehicle)+(SELECT count(*) FROM search.vehicle)+(SELECT count(*) FROM inventory.crawl_publication) AS total`;

  assert.equal(Number(empty?.total), 0);
  yield* sql`DROP TRIGGER reject_receipt ON inventory.crawl_publication`;

  const concurrent = yield* Effect.all([publishBristol(first, raw), publishBristol(first, raw)], {
    concurrency: 2,
  });

  assert.deepEqual(concurrent[0], concurrent[1]);
  assert.equal(concurrent[0].accepted, 13);
  assert.equal(concurrent[0].observed, 13);
  assert.ok(concurrent[0].committedAt >= first.startedAt);

  const [initial] =
    yield* sql`SELECT count(*)::integer AS count FROM inventory.vehicle WHERE first_seen_at=${concurrent[0].committedAt}`;

  assert.equal(initial?.count, 13);
  assert.equal(
    yield* Effect.isFailure(publishBristol({ ...first, startedAt: first.startedAt + 1 }, raw)),
    true,
  );
  assert.equal(
    yield* Effect.isFailure(publishBristol({ ...first, digest: "0".repeat(64) }, raw)),
    true,
  );
  assert.equal(yield* Effect.isFailure(publishBristol(run("2020-01-01"), raw)), true);
  assert.equal(yield* Effect.isFailure(publishBristol(run("2020-01-03"), "{}")), true);
  const next = yield* publishBristol(run("2020-01-03"), raw);
  assert.equal(next.accepted, 13);
  assert.deepEqual(yield* publishBristol(first, raw), concurrent[0]);

  const [summary] =
    yield* sql`SELECT (SELECT count(*)::int FROM inventory.crawl_publication) AS days,(SELECT count(*)::int FROM search.vehicle) AS cards,(SELECT sum(vehicles)::int FROM search.facet_count) AS facets`;

  assert.deepEqual(summary, { days: 2, cards: 13, facets: 13 });
  yield* Effect.logInfo(
    "Verified transaction rollback, concurrent publication, repeated receipt, stale days and search counts",
    summary,
  );
});

const socket = process.env.TEST_PG_SOCKET;

if (!socket || !/^\/tmp\/jyi-postgres\.[a-zA-Z0-9]+$/.test(socket))
  throw new Error("Use the disposable Postgres runner for the Bristol day rehearsal.");

await Effect.runPromise(
  program.pipe(
    Effect.provide(
      PgClient.layer({
        url: Redacted.make(
          "postgresql://" +
            encodeURIComponent(process.env.USER ?? "") +
            "@localhost/postgres?host=" +
            encodeURIComponent(socket),
        ),
        maxConnections: 2,
        prepare: false,
      }),
    ),
  ),
);
