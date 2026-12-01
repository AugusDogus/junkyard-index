import { isDeepStrictEqual } from "node:util";
import { PgClient } from "@effect/sql-pg";
import { candidateSearch } from "./candidate-search.ts";
import { Config, Effect, Option, Schema } from "effect";
import { CaptureFailed, publishCapture } from "./private-capture.ts";
import { parseRecordedRequest } from "./replay-request.ts";
import { recordedFirstHit } from "./recorded-first-hit.ts";

import { scanMembership, type SearchMembership } from "./scan-search.ts";

const Entry = Schema.Struct({
  timestamp: Schema.String,
  signature: Schema.String,
  disposition: Schema.String,
  pathname: Schema.String,
  requestBody: Schema.String,
  responseBody: Schema.String,
  requestHitCount: Schema.optional(Schema.String),
});

const Answer = Schema.Struct({
  nbHits: Schema.Int,
  hits: Schema.Array(Schema.Struct({ objectID: Schema.String })),
});

const batchAnswer = Schema.Struct({ results: Schema.Tuple([Answer]) });
const decodeSingle = Schema.decodeUnknownOption(Schema.fromJsonString(Answer));
const decodeBatch = Schema.decodeUnknownOption(Schema.fromJsonString(batchAnswer));
const parseCount = Schema.decodeUnknownEffect(Schema.String.check(Schema.isPattern(/^\d+$/u)));
const failure = (message: string) => new CaptureFailed({ message });

const program = Effect.gen(function* () {
  const corpus = process.argv[2],
    output = process.argv[3];

  if (!corpus || !output)
    return yield* failure("Pass a private log corpus and a new private evidence filename.");

  const body = yield* Effect.tryPromise({
    try: () => Bun.file(corpus).text(),
    catch: () => failure("Could not read the private log corpus."),
  });

  const logs = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Entry)))(
    body,
  ).pipe(Effect.mapError(() => failure("The log corpus has an invalid format.")));

  const eligible = logs.filter((entry) => entry.disposition === "replayable");

  if (!eligible.length) return yield* failure("The log corpus contains zero replayable requests.");

  const search = yield* candidateSearch;
  const scans = new Map<string, SearchMembership>();

  const results = yield* Effect.forEach(eligible, (entry) =>
    Effect.gen(function* () {
      const spec = yield* parseRecordedRequest(entry.pathname, entry.requestBody);
      const expected = Number(yield* parseCount(entry.requestHitCount));

      const observed =
        entry.pathname === "/1/indexes/*/queries"
          ? Option.map(decodeBatch(entry.responseBody), (batch) => batch.results[0])
          : decodeSingle(entry.responseBody);

      const result = yield* search(spec);
      const first = recordedFirstHit(entry.pathname, entry.responseBody);
      const countKey = JSON.stringify({ ...spec, page: 0, hitsPerPage: 0 });
      const scan = scans.get(countKey) ?? (yield* scanMembership(spec));
      scans.set(countKey, scan);

      return {
        timestamp: entry.timestamp,
        signature: entry.signature,
        expected,
        actual: result.nbHits,
        scanned: scan.n,
        missingEligibleVehicles: scan.missing,
        unexpectedVehicles: scan.unexpected,
        workerRoundTripMs: result.elapsedMs,
        countMatches: expected === result.nbHits,
        completeAnswer: Option.isSome(observed),
        firstHitMatches: first === null ? null : result.hits[0]?.objectID === first,
        pageMatches: Option.match(observed, {
          onNone: () => null,
          onSome: (answer) =>
            answer.nbHits === result.nbHits &&
            isDeepStrictEqual(
              answer.hits.map((hit) => hit.objectID),
              result.hits.map((hit) => hit.objectID),
            ),
        }),
      };
    }),
  );

  const summary = {
    entries: logs.length,
    replayed: results.length,
    completeAnswers: results.filter((r) => r.completeAnswer).length,
    countDifferences: results.filter((r) => !r.countMatches).length,
    scanDifferences: results.filter((r) => r.scanned !== r.actual).length,
    membershipDifferences: results.filter((r) => r.missingEligibleVehicles || r.unexpectedVehicles)
      .length,
    pageDifferences: results.filter((r) => r.pageMatches === false).length,
    recordedFirstHits: results.filter((r) => r.firstHitMatches !== null).length,
    firstHitDifferences: results.filter((r) => r.firstHitMatches === false).length,
  };

  yield* publishCapture(output, JSON.stringify({ summary, results }));
  yield* Effect.logInfo("Production search replay", summary);

  if (
    summary.countDifferences ||
    summary.pageDifferences ||
    summary.scanDifferences ||
    summary.membershipDifferences ||
    summary.firstHitDifferences
  )
    return yield* failure(
      "Search replay found differences. Reconcile the captured inventory timestamps and recorded counts before cutover.",
    );
});

await Effect.runPromise(
  Effect.gen(function* () {
    const url = yield* Config.Redacted("PG_MIGRATION_URL");
    yield* program.pipe(
      Effect.provide(PgClient.layer({ url, maxConnections: 1, prepare: false })),
      Effect.mapError((error) =>
        error instanceof CaptureFailed
          ? error
          : failure(
              "Search replay could not complete. Check the corpus, candidate search schema and database access.",
            ),
      ),
    );
  }),
);
