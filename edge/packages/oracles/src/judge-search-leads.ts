import { createHash } from "node:crypto";
import { PgClient } from "@effect/sql-pg";
import { vehicleSelection, type SearchSpec } from "@junkyard-index/search";
import { Config, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { CaptureFailed, publishCapture } from "./private-capture.ts";
import { parseRecordedRequest } from "./replay-request.ts";
import { recordedFirstHit } from "./recorded-first-hit.ts";
import { SearchLogEntry } from "./search-log-entry.ts";

const fail = (message: string) => new CaptureFailed({ message });

const lead = Schema.Struct({
  retainedEligible: Schema.Boolean,
  sameFirst: Schema.Boolean,
  hasCurrentLead: Schema.Boolean,
  laterPageZeroArrival: Schema.Boolean,
});

function measure(spec: SearchSpec, firstVin: string, timestamp: string) {
  return Effect.gen(function* () {
    const nextSecond = (Math.floor(Date.parse(timestamp) / 1000) + 1) * 1000;

    if (!Number.isSafeInteger(nextSecond))
      return yield* fail("Malformed request timestamp in search log.");
    const sql = yield* SqlClient.SqlClient;
    const { where, order } = yield* vehicleSelection(spec, [], [], { allowTypo: true });

    const [row] = yield* Schema.decodeUnknownEffect(Schema.Tuple([lead]))(
      yield* sql`
      WITH retained AS (
        SELECT * FROM (SELECT vin,known,arrival_ts FROM search.vehicle ${where}) v WHERE vin=${firstVin}
      ), current_lead AS (
        SELECT vin,known,arrival_ts FROM search.vehicle ${where} ORDER BY ${order}
        LIMIT ${Math.min(1, spec.hitsPerPage)} OFFSET ${spec.page * spec.hitsPerPage}
      )
      SELECT EXISTS(SELECT FROM retained) AS "retainedEligible",
        EXISTS(SELECT FROM current_lead WHERE vin=${firstVin}) AS "sameFirst",
        EXISTS(SELECT FROM current_lead) AS "hasCurrentLead",
        EXISTS(SELECT FROM current_lead c JOIN inventory.vehicle v ON v.vin=c.vin
          JOIN retained r ON r.known=c.known AND r.arrival_ts<c.arrival_ts
          WHERE ${spec.page}=0 AND c.vin<>r.vin AND v.first_seen_at>=${nextSecond}) AS "laterPageZeroArrival"`,
    );

    return row;
  });
}

const program = Effect.gen(function* () {
  const [corpus, output] = process.argv.slice(2);

  if (!corpus || !output)
    return yield* fail("Pass the private Algolia log corpus and a new private receipt filename.");

  const text = yield* Effect.tryPromise({
    try: () => Bun.file(corpus).text(),
    catch: () => fail("Could not read the private search log."),
  });

  const entries = yield* Schema.decodeUnknownEffect(
    Schema.fromJsonString(Schema.Array(SearchLogEntry)),
  )(text).pipe(Effect.mapError(() => fail("Invalid Algolia log capture.")));

  const sql = yield* SqlClient.SqlClient;

  const { inventory, results } = yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`;

      const [inventory] = yield* Schema.decodeUnknownEffect(
        Schema.Tuple([
          Schema.Struct({
            revision: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
            acceptedDays: Schema.Natural,
            latestCommitMs: Schema.NullOr(Schema.Int),
          }),
        ]),
      )(
        yield* sql`SELECT coalesce((SELECT sha256 FROM inventory.reconciliation ORDER BY revision DESC LIMIT 1),s.sha256) AS revision,
        (SELECT count(*)::int FROM inventory.crawl_publication) AS "acceptedDays",
        (SELECT max(committed_at)::double precision FROM inventory.crawl_publication) AS "latestCommitMs" FROM inventory.seed s`,
      );

      const results = [];

      for (const entry of entries) {
        if (entry.disposition !== "replayable") continue;
        const first = recordedFirstHit(entry.pathname, entry.responseBody);

        if (first === null) continue;
        const spec = yield* parseRecordedRequest(entry.pathname, entry.requestBody);
        results.push({
          timestamp: entry.timestamp,
          signature: entry.signature,
          page: spec.page,
          ...(yield* measure(spec, first, entry.timestamp)),
        });
      }

      return { inventory, results };
    }),
  );

  if (!results.length)
    return yield* fail(
      "The corpus retained zero nonempty first VINs. Collect actual request logs.",
    );

  const summary = {
    recorded: results.length,
    retainedEligible: results.filter((row) => row.retainedEligible).length,
    sameFirst: results.filter((row) => row.sameFirst).length,
    laterPageZeroArrivals: results.filter((row) => row.laterPageZeroArrival).length,
    currentlyEmptyPages: results.filter((row) => !row.hasCurrentLead).length,
  };

  yield* publishCapture(
    output,
    JSON.stringify({
      corpusSha256: createHash("sha256").update(text).digest("hex"),
      inventory,
      summary,
      results,
    }),
  );
  yield* Effect.logInfo("Recorded first VINs compared with current unrestricted search", summary);
});

await Effect.runPromise(
  Effect.gen(function* () {
    const url = yield* Config.Redacted("PG_MIGRATION_URL");
    yield* program.pipe(Effect.provide(PgClient.layer({ url, maxConnections: 1, prepare: false })));
  }),
);
