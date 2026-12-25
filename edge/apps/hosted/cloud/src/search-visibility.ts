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

function publicationFactsAt(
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

  const publications = Array.from(published, ([source, publishedAt]) => ({ source, publishedAt }));
  const { hidden } = catalogVisibility(now, publications, capture.ownerHidden);

  return Effect.succeed({
    capturedAt: now,
    publications,
    ownerHidden: capture.ownerHidden,
    hidden,
  });
}

export const hiddenSourcesAt = (
  now: number,
  capture: typeof VisibilityCapture.Type,
  parallel: typeof SourcePublications.Type,
) => publicationFactsAt(now, capture, parallel).pipe(Effect.map(hiddenSources));

function hiddenSources(facts: { readonly hidden: ReadonlySet<string> }) {
  return IngestionSource.literals.filter((source) => facts.hidden.has(source));
}

export const readSourcePublicationFacts = (now: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    // Every search runs this. A yard's publications only move forward, so its latest
    // day is enough, and each census plan is read once instead of once per yard per day.
    const [capture] = yield* Schema.decodeUnknownEffect(
      Schema.Tuple([Schema.Struct({ ...VisibilityCapture.fields, accepted: SourcePublications })]),
    )(
      yield* sql`SELECT captured_at::float8 AS "capturedAt", owner_hidden AS "ownerHidden", publications,
      (SELECT coalesce(jsonb_agg(publication),'[]'::jsonb) FROM (
        SELECT p.source,max(coalesce((c.plan#>>'{ordinaryClock,publishedAt}')::bigint,p.committed_at))::float8 AS "publishedAt"
        FROM (
          SELECT p.source,p.day,p.digest,max(p.committed_at) AS committed_at
          FROM inventory.yard y CROSS JOIN LATERAL (
            SELECT source,day,digest,committed_at FROM inventory.crawl_publication
            WHERE source=y.source AND yard=y.code AND committed_at IS NOT NULL ORDER BY day DESC LIMIT 1
          ) p GROUP BY p.source,p.day,p.digest
        ) p LEFT JOIN inventory.source_census c
          ON (p.source,p.day,p.digest)=(c.source,c.day,c.closure_sha256) AND c.receipt IS NOT NULL
        GROUP BY p.source
      ) publication) AS accepted FROM inventory.search_visibility WHERE singleton`,
    );

    const facts = yield* publicationFactsAt(now, capture, capture.accepted);

    const acceptedAt = capture.accepted.reduce<number | null>(
      (latest, row) => (row.publishedAt === null ? latest : Math.max(latest ?? 0, row.publishedAt)),
      null,
    );

    return { ...facts, baselineAt: capture.capturedAt, acceptedAt };
  });

export const readHiddenSources = (now: number) =>
  readSourcePublicationFacts(now).pipe(Effect.map(hiddenSources));
