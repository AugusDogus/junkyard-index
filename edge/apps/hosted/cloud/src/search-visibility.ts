import { IngestionSource } from "@junkyard-index/inventory/source";
import {
  catalogVisibility,
  VisibilityCapture,
  SourcePublications,
} from "@junkyard-index/inventory/source-visibility";
import { STALE_LABEL_AFTER_MS, YardFreshness } from "@junkyard-index/inventory/yard-freshness";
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

const StaleYardRows = Schema.Array(
  Schema.Struct({
    source: IngestionSource,
    code: Schema.NonEmptyString,
    confirmedAt: Schema.NullOr(timestamp),
    sourceHasFresh: Schema.Boolean,
  }),
);

function publicationFactsAt(
  now: number,
  capture: typeof VisibilityCapture.Type,
  parallel: typeof SourcePublications.Type,
  yardStatuses: readonly {
    readonly source: IngestionSource;
    readonly code: string;
    readonly confirmedAt: number | null;
    readonly live: boolean;
  }[] = [],
  sourcesWithFreshYards?: ReadonlySet<string>,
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
    sourcesWithFreshYards,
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

/**
 * Full per-yard visibility and confirmation snapshot for directory and page
 * builders (`site-catalog.ts`, `publication/directory.ts`). Not run per search.
 */
export const readSourcePublicationFacts = (now: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    // Deduplicate (source, day, digest) before joining inventory.source_census so
    // each census plan is read once per source/day/digest rather than once per yard.
    const [capture] = yield* Schema.decodeUnknownEffect(
      Schema.Tuple([Schema.Struct({ ...VisibilityCapture.fields, yards: YardStatusRows })]),
    )(
      yield* sql`WITH yard_pub AS MATERIALIZED (
        SELECT y.source, y.code, y.updated_at, p.day, p.digest, p.committed_at
        FROM inventory.yard y
        LEFT JOIN LATERAL (
          SELECT day, digest, committed_at FROM inventory.crawl_publication
          WHERE source = y.source AND yard = y.code AND committed_at IS NOT NULL ORDER BY day DESC LIMIT 1
        ) p ON true
      ),
      census_clocks AS (
        SELECT p.source, p.day, p.digest,
          coalesce((c.plan#>>'{ordinaryClock,publishedAt}')::bigint, p.committed_at) AS published_at
        FROM (
          SELECT source, day, digest, max(committed_at) AS committed_at
          FROM yard_pub WHERE committed_at IS NOT NULL
          GROUP BY source, day, digest
        ) p
        LEFT JOIN inventory.source_census c
          ON (p.source, p.day, p.digest) = (c.source, c.day, c.closure_sha256) AND c.receipt IS NOT NULL
      )
      SELECT captured_at::float8 AS "capturedAt", owner_hidden AS "ownerHidden", publications,
      (SELECT coalesce(jsonb_agg(yard_row),'[]'::jsonb) FROM (
        SELECT y.source, y.code,
          CASE
            WHEN y.committed_at IS NOT NULL AND y.updated_at <= y.committed_at
              THEN coalesce(c.published_at, y.committed_at)
            WHEN y.updated_at > 0
              THEN y.updated_at
            ELSE coalesce(c.published_at, y.committed_at)
          END::float8 AS "confirmedAt",
          EXISTS(
            SELECT 1 FROM inventory.vehicle v
            WHERE v.source = y.source AND v.location_code = y.code AND v.missing_since_at IS NULL
          ) AS live,
          (y.committed_at IS NOT NULL) AS "fromPublication"
        FROM yard_pub y
        LEFT JOIN census_clocks c
          ON (y.source, y.day, y.digest) = (c.source, c.day, c.digest)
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

/**
 * Lightweight per-search visibility query. Reads each source's latest census
 * receipt once per source (never once per yard), checks live yard presence via
 * `search.yard_point` instead of `inventory.vehicle`, and returns only yards
 * older than the 3-day stale-label threshold.
 */
export const readSearchVisibility = (now: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const staleCutoff = Math.max(0, Math.trunc(now) - STALE_LABEL_AFTER_MS);

    const [capture] = yield* Schema.decodeUnknownEffect(
      Schema.Tuple([
        Schema.Struct({
          ...VisibilityCapture.fields,
          accepted: SourcePublications,
          staleYards: StaleYardRows,
        }),
      ]),
    )(
      yield* sql`WITH source_census_latest AS MATERIALIZED (
        SELECT s.source,
          coalesce((c.plan#>>'{ordinaryClock,publishedAt}')::bigint, (c.receipt->>'committedAt')::bigint) AS published_at
        FROM (SELECT DISTINCT source FROM inventory.yard) s
        LEFT JOIN LATERAL (
          SELECT plan, receipt FROM inventory.source_census
          WHERE source = s.source AND receipt IS NOT NULL
          ORDER BY day DESC, coalesce((receipt->>'committedAt')::bigint, 0) DESC LIMIT 1
        ) c ON true
      )
      SELECT captured_at::float8 AS "capturedAt", owner_hidden AS "ownerHidden", publications,
        (SELECT coalesce(jsonb_agg(publication), '[]'::jsonb) FROM (
          SELECT source, published_at::float8 AS "publishedAt"
          FROM source_census_latest WHERE published_at IS NOT NULL
          UNION ALL
          SELECT p.source, max(p.committed_at)::float8 AS "publishedAt"
          FROM source_census_latest sc
          JOIN inventory.yard y ON y.source = sc.source
          CROSS JOIN LATERAL (
            SELECT source, committed_at FROM inventory.crawl_publication
            WHERE source = y.source AND yard = y.code AND committed_at IS NOT NULL ORDER BY day DESC LIMIT 1
          ) p
          WHERE sc.published_at IS NULL
          GROUP BY p.source
        ) publication) AS accepted,
        (SELECT coalesce(jsonb_agg(stale_yard), '[]'::jsonb) FROM (
          SELECT y.source, y.code,
            CASE
              WHEN p.committed_at IS NOT NULL AND y.updated_at <= p.committed_at
                THEN coalesce((c.plan#>>'{ordinaryClock,publishedAt}')::bigint, p.committed_at)
              WHEN y.updated_at > 0
                THEN y.updated_at
              ELSE coalesce((c.plan#>>'{ordinaryClock,publishedAt}')::bigint, p.committed_at)
            END::float8 AS "confirmedAt",
            EXISTS (
              SELECT 1 FROM inventory.yard y2
              WHERE y2.source = y.source AND y2.updated_at > ${staleCutoff}
                AND EXISTS (
                  SELECT 1 FROM search.yard_point sp2
                  WHERE sp2.source = y2.source AND sp2.location_code = y2.code AND sp2.vehicles > 0
                )
            ) AS "sourceHasFresh"
          FROM inventory.yard y
          LEFT JOIN LATERAL (
            SELECT source, day, digest, committed_at FROM inventory.crawl_publication
            WHERE source = y.source AND yard = y.code AND committed_at IS NOT NULL ORDER BY day DESC LIMIT 1
          ) p ON true
          LEFT JOIN inventory.source_census c
            ON (p.source, p.day, p.digest) = (c.source, c.day, c.closure_sha256) AND c.receipt IS NOT NULL
          WHERE (y.updated_at <= ${staleCutoff} OR y.updated_at <= 0)
            AND EXISTS (
              SELECT 1 FROM search.yard_point sp
              WHERE sp.source = y.source AND sp.location_code = y.code AND sp.vehicles > 0
            )
        ) stale_yard WHERE "confirmedAt" IS NULL OR "confirmedAt" <= ${staleCutoff}) AS "staleYards"
      FROM inventory.search_visibility WHERE singleton`,
    );

    const sourcesWithFreshYards = new Set<string>();

    const staleStatuses = capture.staleYards.map((row) => {
      if (row.sourceHasFresh) sourcesWithFreshYards.add(row.source);

      return { source: row.source, code: row.code, confirmedAt: row.confirmedAt, live: true };
    });

    const facts = yield* publicationFactsAt(
      now,
      capture,
      capture.accepted,
      staleStatuses,
      sourcesWithFreshYards,
    );

    return {
      hiddenSources: hiddenSources(facts),
      hiddenYards: facts.hiddenYards,
      hiddenYardKeys: facts.hiddenYardKeys,
      isYardHidden: facts.isYardHidden,
      yardConfirmedAt: facts.yardConfirmedAt,
    };
  });

export type SearchVisibility = Effect.Success<ReturnType<typeof readSearchVisibility>>;

export const readHiddenSources = (now: number) =>
  readSearchVisibility(now).pipe(Effect.map((visibility) => visibility.hiddenSources));
