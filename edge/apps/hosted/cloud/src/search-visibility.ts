import { IngestionSource } from "@junkyard-index/inventory/source";
import { catalogVisibility } from "@junkyard-index/inventory/source-visibility";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";

const timestamp = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const publications = Schema.Array(
  Schema.Struct({
    source: IngestionSource,
    publishedAt: Schema.NullOr(timestamp),
  }),
);

export const VisibilityCapture = Schema.Struct({
  capturedAt: timestamp,
  ownerHidden: Schema.Array(IngestionSource),
  publications: publications.check(Schema.isMinLength(1)),
});

export class VisibilityUnavailable extends Schema.TaggedError<VisibilityUnavailable>()(
  "VisibilityUnavailable",
  {
    message: Schema.String,
  },
) {}

export function hiddenSourcesAt(
  now: number,
  capture: typeof VisibilityCapture.Type,
  parallel: typeof publications.Type,
) {
  if (capture.capturedAt > now || now - capture.capturedAt >= 86_400_000)
    return Effect.fail(
      new VisibilityUnavailable({
        message:
          "Owner visibility is outside its daily freshness window. Refresh the parallel visibility capture.",
      }),
    );
  const published = new Map(capture.publications.map((p) => [p.source, p.publishedAt]));

  if (
    published.size !== capture.publications.length ||
    capture.publications.some((p) => (p.publishedAt ?? 0) > capture.capturedAt)
  )
    return Effect.fail(
      new VisibilityUnavailable({
        message: "Invalid publication baseline. Recapture source visibility.",
      }),
    );

  for (const p of parallel) {
    if (
      p.publishedAt !== null &&
      p.publishedAt <= now &&
      p.publishedAt > (published.get(p.source) ?? -1)
    )
      published.set(p.source, p.publishedAt);
  }

  const { hidden } = catalogVisibility(
    now,
    Array.from(published, ([source, publishedAt]) => ({ source, publishedAt })),
    capture.ownerHidden,
  );

  return Effect.succeed(IngestionSource.literals.filter((source) => hidden.has(source)));
}

export const readHiddenSources = (now: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const [capture] = yield* Schema.decodeUnknownEffect(Schema.Tuple([VisibilityCapture]))(
      yield* sql`SELECT captured_at::float8 AS "capturedAt", owner_hidden AS "ownerHidden", publications
      FROM inventory.search_visibility WHERE singleton`,
    );

    const accepted = yield* Schema.decodeUnknownEffect(publications)(
      yield* sql`SELECT source,max(committed_at)::float8 AS "publishedAt" FROM inventory.crawl_publication
      WHERE committed_at IS NOT NULL GROUP BY source`,
    );

    return yield* hiddenSourcesAt(now, capture, accepted);
  });
