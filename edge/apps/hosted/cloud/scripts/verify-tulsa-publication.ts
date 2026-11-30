import assert from "node:assert/strict";
import { join } from "node:path";
import { Effect, Option, Redacted, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { PgClient } from "@effect/sql-pg";
import {
  TulsaControlUrls,
  type TulsaDocumentReceipt,
  TulsaTranscript,
} from "@junkyard-index/crawlers/tulsa-transcript";
import { publishTulsa } from "../src/tulsa/publish.ts";

const root = process.argv[2];
const socket = process.env.TEST_PG_SOCKET;

if (!root || !socket || !/^\/tmp\/jyi-postgres\.[a-zA-Z0-9]+$/.test(socket))
  throw new Error(
    "Pass the private Tulsa qualification archive using the disposable PostgreSQL runner.",
  );

const directory = join(root, "research", "ks_ok_nm_tx");

const proof = Schema.decodeUnknownSync(
  Schema.Struct({
    source: Schema.Literal("chasencars"),
    acceptedDonors: Schema.Int,
    responseHashes: Schema.Array(
      Schema.Struct({ key: Schema.String, bytes: Schema.Int, sha256: Schema.String }),
    ),
  }),
)(await Bun.file(join(root, "chasencars-root-verification.json")).json());

const keys = [
  "r3-chase-root",
  "r3-chase-yard",
  "r3-chase-inventory",
  "r3-chase-closing-inventory",
  "r3-chase-closing-yard",
  "r3-chase-closing-owner",
];

const originals = await Promise.all(
  keys.map(async (key, ordinal) => {
    const independent = proof.responseHashes.find((row) => row.key === key);
    assert.ok(independent);
    const path = join(directory, "evidence", key);

    const native = Schema.decodeUnknownSync(
      Schema.Struct({
        url: Schema.String,
        status: Schema.Literal(200),
        bodyComplete: Schema.Literal(true),
        bytes: Schema.Int,
      }),
    )(await Bun.file(path + ".json").json());

    assert.equal(native.bytes, independent.bytes);
    assert.equal(native.url, TulsaControlUrls[ordinal]);

    return {
      url: native.url,
      ordinal,
      attempt: crypto.randomUUID(),
      bytes: independent.bytes,
      sha256: independent.sha256,
    };
  }),
);

const candidates = Schema.decodeUnknownSync(
  Schema.Array(
    Schema.Struct({
      vin: Schema.NonEmptyString,
      year: Schema.Int,
      make: Schema.NonEmptyString,
      model: Schema.NonEmptyString,
      availableDate: Schema.NullOr(Schema.String),
      stockNumber: Schema.NullOr(Schema.String),
      row: Schema.NullOr(Schema.String),
      color: Schema.NullOr(Schema.String),
      detailsUrl: Schema.NonEmptyString,
    }),
  ),
)(await Bun.file(join(directory, "chasencars-qualified-candidates.json")).json());

const expected = [...candidates].sort((a, b) => (a.vin < b.vin ? -1 : a.vin > b.vin ? 1 : 0));
const day = "2026-11-15";

const run = Schema.decodeUnknownSync(TulsaTranscript)({
  day,
  workerStart: Date.parse(day + "T01:00:00Z"),
  ordinaryRun: crypto.randomUUID(),
  receipts: originals,
});

const load = (r: TulsaDocumentReceipt) =>
  Effect.promise(
    async () =>
      new Uint8Array(
        await Bun.file(join(directory, "evidence", keys[r.ordinal] + ".body")).arrayBuffer(),
      ),
  );

const check = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO inventory.publication_bootstrap VALUES(true,repeat('a',64),12,0,0,0)`;
  yield* sql`INSERT INTO inventory.yard(source,code,name,city,state,updated_at) VALUES('chasencars','tulsa','Chase N Cars','Tulsa','OK',0)`;
  // A test-only ledger keyed by ordinary run models the seal's statement in the same transaction.
  yield* sql`CREATE TABLE rehearsal_seal(id uuid PRIMARY KEY)`;

  const seal = (transcript: typeof TulsaTranscript.Type) =>
    Effect.gen(function* () {
      assert.ok(Option.isSome(yield* Effect.serviceOption(sql.transactionService)));
      assert.deepEqual(transcript, run);
      yield* sql`INSERT INTO rehearsal_seal VALUES(${transcript.ordinaryRun}::uuid) ON CONFLICT DO NOTHING`;
    });

  const publish = () => publishTulsa(run, load, seal);
  assert.equal((yield* publish().pipe(Effect.result))._tag, "Failure");

  assert.deepEqual(yield* sql`SELECT count(*)::int AS count FROM rehearsal_seal`, [{ count: 0 }]);
  yield* sql`INSERT INTO inventory.accepted_census_baseline VALUES('chasencars','tulsa','fixture-ordinary','fixture-source',${run.workerStart - 100},${proof.acceptedDonors * 3},repeat('c',64))`;
  assert.equal((yield* publish().pipe(Effect.result))._tag, "Failure");
  assert.deepEqual(
    yield* sql`SELECT (SELECT count(*) FROM inventory.crawl_publication)::int AS days, (SELECT count(*) FROM inventory.vehicle)::int AS vehicles, (SELECT count(*) FROM rehearsal_seal)::int AS seals`,
    [{ days: 0, vehicles: 0, seals: 0 }],
  );
  yield* sql`UPDATE inventory.accepted_census_baseline SET accepted=${proof.acceptedDonors} WHERE source='chasencars' AND yard='tulsa'`;
  const committed = yield* Effect.all([publish(), publish()], { concurrency: 2 });
  assert.deepEqual(committed[0], committed[1]);
  assert.equal(committed[0].accepted, expected.length);
  assert.equal(committed[0].observed, expected.length);

  const rows =
    yield* sql`SELECT vin,year,source_make AS make,source_model AS model,available_date AS "availableDate",stock_number AS "stockNumber",row,color,details_url AS "detailsUrl" FROM inventory.vehicle WHERE source='chasencars' AND location_code='tulsa' ORDER BY vin COLLATE "C"`;

  assert.deepEqual(rows, expected);

  const totals =
    yield* sql`SELECT (SELECT count(*) FROM inventory.crawl_publication)::int AS days, (SELECT count(*) FROM search.vehicle WHERE source='chasencars' AND location_code='tulsa')::int AS cards,(SELECT sum(vehicles) FROM search.facet_count WHERE source='chasencars' AND location_code='tulsa')::int AS facets,(SELECT count(*) FROM rehearsal_seal)::int AS seals`;

  assert.deepEqual(totals, [
    { days: 1, cards: expected.length, facets: expected.length, seals: 1 },
  ]);
  const conflict = { ...run, ordinaryRun: crypto.randomUUID() };
  assert.equal(
    (yield* publishTulsa(conflict, load, () => Effect.void).pipe(Effect.result))._tag,
    "Failure",
  );
  yield* Effect.logInfo("Tulsa original controls published atomically to disposable PostgreSQL", {
    bodies: originals.length,
    bytes: originals.reduce((sum, r) => sum + r.bytes, 0),
    ...totals[0],
    liveDays: 0,
  });
});

await Effect.runPromise(
  check.pipe(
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
