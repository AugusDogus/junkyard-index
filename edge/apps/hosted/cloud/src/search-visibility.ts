import { IngestionSource } from "@junkyard-index/inventory/source";
import {
  catalogVisibility,
  VisibilityCapture,
  SourcePublications,
} from "@junkyard-index/inventory/source-visibility";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";

export class VisibilityUnavailable extends Schema.TaggedError<VisibilityUnavailable>()(
  "VisibilityUnavailable",
  {
    message: Schema.String,
  },
) {}

export function hiddenSourcesAt(
  now: number,
  capture: typeof VisibilityCapture.Type,
  parallel: typeof SourcePublications.Type,
) {
  if (capture.capturedAt > now)
    return Effect.fail(
      new VisibilityUnavailable({
        message:
          "The source visibility capture is dated in the future. Verify the publication clock.",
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

    const [capture] = yield* Schema.decodeUnknownEffect(
      Schema.Tuple([Schema.Struct({ ...VisibilityCapture.fields, accepted: SourcePublications })]),
    )(
      yield* sql`SELECT captured_at::float8 AS "capturedAt", owner_hidden AS "ownerHidden", publications,
      (SELECT coalesce(jsonb_agg(publication),'[]'::jsonb) FROM (
        SELECT source,max(committed_at)::float8 AS "publishedAt" FROM inventory.crawl_publication
        WHERE committed_at IS NOT NULL GROUP BY source
      ) publication) AS accepted FROM inventory.search_visibility WHERE singleton`,
    );

    return yield* hiddenSourcesAt(now, capture, capture.accepted);
  });
