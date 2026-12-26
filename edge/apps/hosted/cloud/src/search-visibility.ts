import { IngestionSource } from "@junkyard-index/inventory/source";
import {
  catalogVisibility,
  VisibilityCapture,
  SourcePublications,
} from "@junkyard-index/inventory/source-visibility";
import { YardFreshness } from "@junkyard-index/inventory/yard-freshness";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";

export class VisibilityUnavailable extends Schema.TaggedError<VisibilityUnavailable>()(
  "VisibilityUnavailable",
  {
    message: Schema.String,
  },
) {}

const timestamp = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const YardStatusRows = Schema.Array(
  Schema.Struct({
    source: IngestionSource,
    code: Schema.NonEmptyString,
    confirmedAt: Schema.NullOr(timestamp),
    live: Schema.Boolean,
    fromPublication: Schema.Boolean,
  }),
);

function publicationFactsAt(
  now: number,
  capture: typeof VisibilityCapture.Type,
  parallel: typeof SourcePublications.Type,
  yardStatuses: typeof YardStatusRows.Type = [],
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

  const yardConfirmedAt = new Map<string, number | null>();
  const liveYards: { source: IngestionSource; code: string; confirmedAt: number | null }[] = [];

  for (const row of yardStatuses) {
    const confirmedAt =
      row.confirmedAt !== null && row.confirmedAt > 0 && row.confirmedAt <= now
        ? row.confirmedAt
        : null;

    yardConfirmedAt.set(YardFreshness.yardKey(row.source, row.code), confirmedAt);

    if (row.live) {
      liveYards.push({ source: row.source, code: row.code, confirmedAt });
    }
  }

  const publications = Array.from(published, ([source, publishedAt]) => ({ source, publishedAt }));

  const visibility = catalogVisibility(
    now,
    publications,
    capture.ownerHidden,
    liveYards.length > 0 ? liveYards : undefined,
  );

  return Effect.succeed({
    capturedAt: now,
    publications,
    ownerHidden: capture.ownerHidden,
    hidden: visibility.hidden,
    hiddenYards: visibility.hiddenYards,
    hiddenYardKeys: visibility.hiddenYardKeys,
    isYardHidden: visibility.isYardHidden,
    outageGuardActive: visibility.outageGuardActive,
    yardConfirmedAt,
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

    // Every search runs this. Reading per-yard confirmed timestamps from inventory.yard
    // alongside each yard's latest crawl_publication covers both post-cutover and
    // pre-cutover preserved yards in one query without scanning search.vehicle.
    const [capture] = yield* Schema.decodeUnknownEffect(
      Schema.Tuple([Schema.Struct({ ...VisibilityCapture.fields, yards: YardStatusRows })]),
    )(
      yield* sql`SELECT captured_at::float8 AS "capturedAt", owner_hidden AS "ownerHidden", publications,
      (SELECT coalesce(jsonb_agg(yard_row),'[]'::jsonb) FROM (
        SELECT y.source, y.code,
          CASE
            WHEN p.committed_at IS NOT NULL AND y.updated_at <= p.committed_at
              THEN coalesce((c.plan#>>'{ordinaryClock,publishedAt}')::bigint, p.committed_at)
            WHEN y.updated_at > 0
              THEN y.updated_at
            ELSE coalesce((c.plan#>>'{ordinaryClock,publishedAt}')::bigint, p.committed_at)
          END::float8 AS "confirmedAt",
          EXISTS(
            SELECT 1 FROM inventory.vehicle v
            WHERE v.source = y.source AND v.location_code = y.code AND v.missing_since_at IS NULL
          ) AS live,
          (p.committed_at IS NOT NULL) AS "fromPublication"
        FROM inventory.yard y
        LEFT JOIN LATERAL (
          SELECT source, day, digest, committed_at FROM inventory.crawl_publication
          WHERE source = y.source AND yard = y.code AND committed_at IS NOT NULL ORDER BY day DESC LIMIT 1
        ) p ON true
        LEFT JOIN inventory.source_census c
          ON (p.source, p.day, p.digest) = (c.source, c.day, c.closure_sha256) AND c.receipt IS NOT NULL
      ) yard_row) AS yards FROM inventory.search_visibility WHERE singleton`,
    );

    const acceptedBySource = new Map<IngestionSource, number>();
    let acceptedAt: number | null = null;

    for (const row of capture.yards) {
      if (!row.fromPublication || row.confirmedAt === null) continue;
      const prior = acceptedBySource.get(row.source);

      if (prior === undefined || row.confirmedAt > prior) {
        acceptedBySource.set(row.source, row.confirmedAt);
      }

      if (acceptedAt === null || row.confirmedAt > acceptedAt) {
        acceptedAt = row.confirmedAt;
      }
    }

    const accepted = Array.from(acceptedBySource, ([source, publishedAt]) => ({
      source,
      publishedAt,
    }));

    const facts = yield* publicationFactsAt(now, capture, accepted, capture.yards);

    return { ...facts, baselineAt: capture.capturedAt, acceptedAt };
  });

export const readSearchVisibility = (now: number) =>
  readSourcePublicationFacts(now).pipe(
    Effect.map((facts) => ({
      hiddenSources: hiddenSources(facts),
      hiddenYards: facts.hiddenYards,
      hiddenYardKeys: facts.hiddenYardKeys,
      isYardHidden: facts.isYardHidden,
      yardConfirmedAt: facts.yardConfirmedAt,
    })),
  );

export const readHiddenSources = (now: number) =>
  readSourcePublicationFacts(now).pipe(Effect.map(hiddenSources));
