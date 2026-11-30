import { PgClient } from "@effect/sql-pg";
import { search } from "@junkyard-index/search";
import { Config, Effect, Schema } from "effect";
import { SqlClient, Statement } from "effect/sql";
import { CaptureFailed, publishCapture } from "./private-capture.ts";
import { parseRecordedRequest } from "./replay-request.ts";

const Entry = Schema.Struct({
  timestamp: Schema.String,
  signature: Schema.String,
  disposition: Schema.String,
  pathname: Schema.String,
  requestBody: Schema.String,
});

const Plan = Schema.Struct({
  Plan: Schema.JsonObject,
  "Planning Time": Schema.Number,
  "Execution Time": Schema.Number,
});

const Rows = Schema.Tuple([Schema.Struct({ "QUERY PLAN": Schema.Tuple([Plan]) })]);
const failure = (message: string) => new CaptureFailed({ message });

function explainEntry(entry: typeof Entry.Type) {
  return Effect.gen(function* () {
    const spec = yield* parseRecordedRequest(entry.pathname, entry.requestBody);
    const sql = yield* SqlClient.SqlClient;
    const selects: Statement.Statement<unknown>[] = [];

    yield* search(spec).pipe(
      Effect.provideService(Statement.CurrentTransformer, (statement) =>
        Effect.sync(() => {
          if (statement.compile()[0].startsWith("SELECT ")) selects.push(statement);

          return statement;
        }),
      ),
    );

    const [count, page] = selects;

    if (
      selects.length !== 2 ||
      !count?.compile()[0].match(/^SELECT (count\(|coalesce\(sum\()/u) ||
      !page?.compile()[0].startsWith("SELECT card FROM ")
    )
      return yield* failure(
        "Search changed its SQL. Identify every count and page statement before profiling.",
      );

    const explain = (statement: Statement.Statement<unknown>) =>
      Effect.gen(function* () {
        const rows = yield* sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${statement}`;
        const [row] = yield* Schema.decodeUnknownEffect(Rows)(rows);

        return row["QUERY PLAN"][0];
      });

    return yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`;

        return {
          timestamp: entry.timestamp,
          signature: entry.signature,
          count: yield* explain(count),
          page: yield* explain(page),
        };
      }),
    );
  });
}

const program = Effect.gen(function* () {
  const corpus = process.argv[2],
    output = process.argv[3];

  if (!corpus || !output)
    return yield* failure("Pass a private corpus and a new private output filename.");

  const input = yield* Effect.tryPromise({
    try: () => Bun.file(corpus).text(),
    catch: () => failure("Could not read the private corpus."),
  });

  const logs = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Entry)))(input);
  const eligible = logs.filter((entry) => entry.disposition === "replayable");

  if (!eligible.length) return yield* failure("The corpus contains zero replayable requests.");
  const results = yield* Effect.forEach(eligible, explainEntry, { concurrency: 1 });
  const summary = { entries: logs.length, replayed: results.length, plans: results.length * 2 };
  yield* publishCapture(output, JSON.stringify({ summary, results }));
  yield* Effect.logInfo("Postgres search plans", summary);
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
              "Could not collect every plan. Check the private corpus, database connection and parallel search schema.",
            ),
      ),
    );
  }),
);
