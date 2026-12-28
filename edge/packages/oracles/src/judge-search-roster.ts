import { PgClient } from "@effect/sql-pg";
import { vehicleSelection, type SearchSpec } from "@junkyard-index/search";
import { Config, Effect, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { CaptureFailed, publishCapture } from "./private-capture.ts";
import { recordedAnswer, recordedCountPrecision } from "./recorded-answer.ts";
import { recordedFirstHit } from "./recorded-first-hit.ts";
import { parseRecordedRequest } from "./replay-request.ts";
import { scanMembership } from "./scan-search.ts";

const Roster = Schema.Struct({
  timestamp: Schema.String.check(Schema.makeFilter((v) => Number.isFinite(Date.parse(v)))),
  signature: Schema.NonEmptyString,
  vins: Schema.Array(Schema.NonEmptyString).check(
    Schema.makeFilter((v) => new Set(v).size === v.length),
  ),
});

const Corpus = Schema.Array(
  Schema.Struct({
    timestamp: Schema.String,
    signature: Schema.String,
    pathname: Schema.String,
    disposition: Schema.String,
    requestBody: Schema.String,
    responseBody: Schema.String,
    requestExhaustiveNbHits: Schema.optionalKey(Schema.Boolean),
    requestHitCount: Schema.optionalKey(Schema.String),
  }),
);

const Counts = Schema.Tuple([
  Schema.Struct({
    historical: Schema.Int,
    indexed: Schema.Int,
    shared: Schema.Int,
    departed: Schema.Int,
    retainedOutsideResult: Schema.Int,
    laterArrivals: Schema.Int,
    otherAdditions: Schema.Int,
  }),
]);

const fail = (message: string) => new CaptureFailed({ message });

const read = (filename: string) =>
  Effect.tryPromise({
    try: () => Bun.file(filename).text(),
    catch: () => fail("Could not read a private search oracle input."),
  });

function compareInventory(roster: typeof Roster.Type, spec: SearchSpec) {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const indexed = yield* vehicleSelection(spec, [], [], { allowTypo: true });
    const nextSecond = (Math.floor(Date.parse(roster.timestamp) / 1000) + 1) * 1000;

    return yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`;

        const rows = yield* sql`
        WITH historical AS (SELECT jsonb_array_elements_text(${JSON.stringify(roster.vins)}::jsonb) AS vin),
          indexed AS (SELECT vin FROM search.vehicle ${indexed.where})
        SELECT count(h.vin)::int AS historical, count(i.vin)::int AS indexed,
          (count(*) FILTER (WHERE h.vin IS NOT NULL AND i.vin IS NOT NULL))::int AS shared,
          (count(*) FILTER (WHERE h.vin IS NOT NULL AND v.vin IS NULL))::int AS departed,
          (count(*) FILTER (WHERE h.vin IS NOT NULL AND i.vin IS NULL AND v.vin IS NOT NULL))::int AS "retainedOutsideResult",
          (count(*) FILTER (WHERE h.vin IS NULL AND v.first_seen_at >= ${nextSecond}))::int AS "laterArrivals",
          (count(*) FILTER (WHERE h.vin IS NULL AND v.first_seen_at < ${nextSecond}))::int AS "otherAdditions"
        FROM historical h FULL JOIN indexed i USING (vin)
        LEFT JOIN inventory.vehicle v ON v.vin = coalesce(h.vin, i.vin)`;

        const [counts] = yield* Schema.decodeUnknownEffect(Counts)(rows);
        const scan = yield* scanMembership(spec);

        if (
          counts.historical !== roster.vins.length ||
          counts.historical !== counts.shared + counts.departed + counts.retainedOutsideResult ||
          counts.indexed !== counts.shared + counts.laterArrivals + counts.otherAdditions
        )
          return yield* fail("The historical and indexed VIN partitions did not reconcile.");

        return { counts, scan };
      }),
    );
  });
}

const judge = Effect.gen(function* () {
  const [corpusFile, rosterFile, output] = process.argv.slice(2);

  if (!corpusFile || !rosterFile || !output)
    return yield* fail(
      "Pass the private corpus, request-time VIN roster and a new private receipt filename.",
    );

  const roster = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Roster))(
    yield* read(rosterFile),
  );

  const corpus = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Corpus))(
    yield* read(corpusFile),
  );

  const matches = corpus.filter(
    (row) =>
      row.timestamp === roster.timestamp &&
      row.signature === roster.signature &&
      row.disposition === "replayable",
  );

  const entry = matches[0];

  if (matches.length !== 1 || !entry || !entry.requestHitCount)
    return yield* fail(
      "The timestamp and signature must identify exactly one replayable request with a recorded count.",
    );

  const reportedCount = yield* Schema.decodeUnknownEffect(
    Schema.String.check(Schema.isPattern(/^\d+$/u)),
  )(entry.requestHitCount);

  const spec = yield* parseRecordedRequest(entry.pathname, entry.requestBody);
  const { counts, scan } = yield* compareInventory(roster, spec);
  const first = recordedFirstHit(entry.pathname, entry.responseBody);

  const answer = recordedAnswer(entry.pathname, entry.responseBody);

  const observed = Option.match(answer, {
    onSome: (answer) => answer.hits.map((hit) => hit.objectID),
    onNone: () => (first === null ? [] : [first]),
  });

  const historical = new Set(roster.vins);
  const missingRecordedIds = observed.filter((id) => !historical.has(id)).length;

  const result = {
    recordedCount: Number(reportedCount),
    reportedMinusHistorical: Number(reportedCount) - counts.historical,
    countPrecision: recordedCountPrecision(answer, entry.requestExhaustiveNbHits),
    ...counts,
    scan,
    recordedIds: observed.length,
    missingRecordedIds,
  };

  yield* publishCapture(
    output,
    JSON.stringify({ timestamp: roster.timestamp, signature: roster.signature, ...result }),
  );
  yield* Effect.logInfo("Request-time VIN reconciliation", result);

  if (
    result.countPrecision === "conflicting" ||
    (result.reportedMinusHistorical !== 0 && result.countPrecision !== "estimated") ||
    missingRecordedIds ||
    counts.retainedOutsideResult ||
    counts.otherAdditions ||
    counts.indexed !== scan.n ||
    scan.missing ||
    scan.unexpected
  )
    return yield* fail(
      "Recorded counts, VIN membership or inventory changes require reconciliation. Review the private receipt before cutover.",
    );
});

await Effect.runPromise(
  Effect.gen(function* () {
    const url = yield* Config.Redacted("PG_MIGRATION_URL");
    yield* judge.pipe(
      Effect.provide(PgClient.layer({ url, maxConnections: 1, prepare: false })),
      Effect.mapError((cause) =>
        cause instanceof CaptureFailed
          ? cause
          : fail("The roster comparison failed. Verify the private files and database access."),
      ),
    );
  }),
);
