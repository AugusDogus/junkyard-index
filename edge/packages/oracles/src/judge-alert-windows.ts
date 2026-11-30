import { PgClient } from "@effect/sql-pg";
import { IngestionSource } from "@junkyard-index/inventory/source";
import { AlertRequest } from "@junkyard-index/search/alert-match";
import { AlertPreview, previewLimit } from "@junkyard-index/search/alert-preview";
import { Config, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { candidateRequest } from "./candidate-search.ts";
import { CaptureFailed } from "./private-capture.ts";

const Anchor = Schema.Tuple([Schema.Struct({ sec: Schema.Int, source: IngestionSource })]);
const Count = Schema.Tuple([Schema.Struct({ n: Schema.Int })]);

const Result = Schema.fromJsonString(
  Schema.Struct({
    matchedCount: Schema.Int,
    completion: Schema.Struct({ status: Schema.Literal("complete") }),
    vehicles: Schema.Array(AlertPreview),
  }),
);

const Intent = Schema.Struct({
  query: Schema.String,
  filters: Schema.fromJsonString(Schema.JsonObject),
});

const Fixture = Schema.Struct({ recordedIntentMatches: Schema.Array(Intent) });
const fail = (message: string) => new CaptureFailed({ message });

const compare = Effect.gen(function* () {
  const path = process.argv[2];

  if (!path) return yield* fail("Pass the private alert fixture.");

  const fixture = yield* Schema.decodeUnknownEffect(Fixture)(
    yield* Effect.tryPromise({
      try: () => Bun.file(path).json(),
      catch: () => fail("Could not read the private fixture."),
    }),
  );

  const sql = yield* SqlClient.SqlClient;
  const post = yield* candidateRequest;

  const request = (input: typeof AlertRequest.Type) =>
    post("/internal/alert-match", input).pipe(
      Effect.flatMap(({ text }) =>
        Schema.decodeUnknownEffect(Result)(text, { onExcessProperty: "error" }),
      ),
    );

  const [anchor] = yield* Schema.decodeUnknownEffect(Anchor)(
    yield* sql`
    SELECT (first_seen_at / 1000)::int AS sec, source FROM inventory.vehicle
    WHERE first_sighting = 'arrival' AND missing_since_at IS NULL AND coalesce(missing_run_count,0) = 0
    ORDER BY first_seen_at DESC, vin LIMIT 1`,
  );

  const end = anchor.sec * 1000;

  const initial = {
    query: "",
    filters: {},
    hiddenSources: [],
    lastCheckedAtMs: null,
    checkedThroughMs: end + 999,
  };

  const bounds = [
    initial,
    { ...initial, lastCheckedAtMs: end - 1 },
    { ...initial, lastCheckedAtMs: end + 500 },
    { ...initial, lastCheckedAtMs: end - 1, hiddenSources: [anchor.source] },
  ];

  const counts = [];

  for (const bound of bounds) {
    // Millisecond bounds on raw inventory are independent of the indexed seconds and card flags.
    const [raw] = yield* Schema.decodeUnknownEffect(Count)(
      yield* sql`
      SELECT count(*)::int AS n FROM inventory.vehicle
      WHERE first_seen_at < ${end + 1000} AND missing_since_at IS NULL AND coalesce(missing_run_count,0)=0
      ${bound.lastCheckedAtMs === null ? sql`` : sql`AND first_sighting='arrival' AND first_seen_at >= ${(Math.floor(bound.lastCheckedAtMs / 1000) + 1) * 1000}`}
      ${bound.hiddenSources.length ? sql`AND source <> ${anchor.source}` : sql``}`,
    );

    const result = yield* request(bound);

    if (result.matchedCount !== raw.n || result.vehicles.length !== Math.min(previewLimit, raw.n))
      return yield* fail(
        `Window ${counts.length + 1}: expected ${raw.n} eligible vehicles, received ${result.matchedCount} and ${result.vehicles.length} previews.`,
      );
    counts.push(raw.n);
  }

  if (!counts[1] || counts[2] !== 0 || counts[3] === counts[1])
    return yield* fail(
      "The inventory anchor did not distinguish the time and hidden-source controls.",
    );

  const criteria = new Set<string>();
  let previewed = 0;

  for (const { query, filters } of fixture.recordedIntentMatches) {
    const key = JSON.stringify([query, filters]);

    if (criteria.has(key)) continue;
    criteria.add(key);

    const input = yield* Schema.decodeUnknownEffect(AlertRequest)(
      { ...initial, query, filters },
      { onExcessProperty: "error" },
    );

    const result = yield* request(input);

    if (result.vehicles.length !== Math.min(previewLimit, result.matchedCount))
      return yield* fail("Saved alert replay returned an inconsistent preview count.");
    previewed += result.vehicles.length;
  }

  yield* Effect.logInfo("Private parallel alert checks", {
    windowCounts: counts,
    distinctSavedCriteria: criteria.size,
    currentInventoryPreviews: previewed,
  });
});

await Effect.runPromise(
  Effect.gen(function* () {
    const url = yield* Config.Redacted("PG_MIGRATION_URL");
    yield* compare.pipe(
      Effect.provide(PgClient.layer({ url, maxConnections: 1, prepare: false })),
      Effect.mapError((cause) =>
        cause instanceof CaptureFailed
          ? cause
          : fail("Could not validate the private fixture, Worker response or parallel inventory."),
      ),
    );
  }),
);
