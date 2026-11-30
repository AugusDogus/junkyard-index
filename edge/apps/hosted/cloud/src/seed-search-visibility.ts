import { PgClient } from "@effect/sql-pg";
import { IngestionSource } from "@junkyard-index/inventory/source";
import { Clock, Config, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { VisibilityCapture } from "@junkyard-index/inventory/source-visibility";
import { hiddenSourcesAt, VisibilityUnavailable } from "./search-visibility.ts";

const Grant = Schema.Struct({
  at: Schema.DateFromString,
  tier: Schema.Literal("free"),
  hiddenSources: Schema.Array(IngestionSource),
  page: Schema.Literal("0"),
  hitsPerPage: Schema.Literal("24"),
  offset: Schema.Literal("0"),
  length: Schema.Literal("24"),
});

const fail = (message: string) => new VisibilityUnavailable({ message });

const read = (path: string) =>
  Effect.tryPromise({
    try: () => Bun.file(path).text(),
    catch: () => fail("Could not read the private visibility inputs."),
  });

const seed = Effect.gen(function* () {
  const [directory, oracle] = process.argv.slice(2);

  if (!directory || !oracle)
    return yield* fail(
      "Pass the private directory capture and independent anonymous grant capture.",
    );

  const facts = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(VisibilityCapture))(
    yield* read(directory),
  );

  const grant = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Grant))(
    yield* read(oracle),
  );

  const now = yield* Clock.currentTimeMillis;

  if (facts.capturedAt > now || now - facts.capturedAt >= 86_400_000)
    return yield* fail(
      "Bootstrap visibility evidence has expired. Recapture the source settings and publication times.",
    );

  // Both independent captures must be fresh. Their acquisition order is immaterial.
  if (grant.at.getTime() > now || now - grant.at.getTime() >= 86_400_000)
    return yield* fail("Anonymous grant evidence has expired. Recapture the restrictions.");
  const actual = yield* hiddenSourcesAt(Math.max(facts.capturedAt, grant.at.getTime()), facts, []);

  if (
    actual.length !== grant.hiddenSources.length ||
    actual.some((source) => !grant.hiddenSources.includes(source))
  )
    return yield* fail(
      "Source visibility disagrees with the signed anonymous grant. Reconcile the captures before publication.",
    );
  const sql = yield* SqlClient.SqlClient;

  const result = yield* sql`INSERT INTO inventory.search_visibility VALUES
    (true,${facts.capturedAt},${JSON.stringify(facts.ownerHidden)}::jsonb,${JSON.stringify(facts.publications)}::jsonb)
    ON CONFLICT(singleton) DO UPDATE SET captured_at=EXCLUDED.captured_at, owner_hidden=EXCLUDED.owner_hidden, publications=EXCLUDED.publications
      WHERE inventory.search_visibility.captured_at < EXCLUDED.captured_at OR
        (inventory.search_visibility.captured_at=EXCLUDED.captured_at AND inventory.search_visibility.owner_hidden=EXCLUDED.owner_hidden
        AND inventory.search_visibility.publications=EXCLUDED.publications)
    RETURNING singleton`;

  if (result.length !== 1)
    return yield* fail("A newer or conflicting visibility capture is already published.");
  yield* Effect.logInfo("Verified guest visibility", {
    capturedAt: facts.capturedAt,
    publications: facts.publications.length,
    hidden: actual.length,
  });
});

await Effect.runPromise(
  Effect.gen(function* () {
    const url = yield* Config.Redacted("PG_MIGRATION_URL");
    yield* seed.pipe(Effect.provide(PgClient.layer({ url, maxConnections: 1, prepare: false })));
  }),
);
