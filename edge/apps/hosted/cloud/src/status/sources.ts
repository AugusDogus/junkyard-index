import { outageAfter } from "./outage.ts";
import {
  activeIngestionSources,
  sourceDisplayNames,
  type IngestionSource,
} from "@junkyard-index/inventory/source";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { hasIndependentYards } from "../publication/source-policy.ts";

const sourceStaleAfterHours = 36;
const activeSourcesJson = JSON.stringify(activeIngestionSources);
const independentSourcesJson = JSON.stringify(activeIngestionSources.filter(hasIndependentYards));

const Publication = Schema.Struct({
  source: Schema.String,
  publishedAt: Schema.NullOr(Schema.Int),
});

export const readSourceHealth = (now: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    // The imported per-yard census and native commits both prove an accepted publication.
    // The copied search visibility cache describes the legacy site, so it cannot pass this check.
    // Resolve each yard's latest accepted publish via the (source, yard, day) primary key without
    // a lookback cutoff so stale yards never drop out after 14 days. For independent-yard sources,
    // scope to live yards in search.yard_point (falling back to published yards when a source has
    // no live yard_point rows) so retired or 0-car yards never mark a healthy source stale.
    const rows = yield* Schema.decodeUnknownEffect(Schema.Array(Publication))(
      yield* sql`WITH active_sources AS (
          SELECT jsonb_array_elements_text(${activeSourcesJson}::jsonb) AS source
        ),
        independent_sources AS (
          SELECT jsonb_array_elements_text(${independentSourcesJson}::jsonb) AS source
        ),
        live_independent_yards AS MATERIALIZED (
          SELECT DISTINCT sp.source, sp.location_code AS code
          FROM search.yard_point sp
          JOIN independent_sources ind ON ind.source = sp.source
          WHERE sp.vehicles > 0
        ),
        candidate_yards AS (
          SELECT y.source, y.code AS yard, false AS is_independent, false AS source_has_live
          FROM inventory.yard y
          JOIN active_sources a ON a.source = y.source
          WHERE NOT EXISTS (SELECT 1 FROM independent_sources ind WHERE ind.source = y.source)
          UNION ALL
          SELECT ly.source, ly.code AS yard, true AS is_independent, true AS source_has_live
          FROM live_independent_yards ly
          UNION ALL
          SELECT y.source, y.code AS yard, true AS is_independent, false AS source_has_live
          FROM inventory.yard y
          JOIN independent_sources ind ON ind.source = y.source
          WHERE NOT EXISTS (SELECT 1 FROM live_independent_yards ly WHERE ly.source = y.source)
        )
        SELECT
          cy.source,
          CASE
            WHEN cy.is_independent THEN
              CASE
                WHEN bool_or(pub.yard_at IS NULL) THEN NULL
                ELSE min(pub.yard_at)
              END
            ELSE max(pub.yard_at)
          END::float8 AS "publishedAt"
        FROM candidate_yards cy
        LEFT JOIN inventory.accepted_census_baseline b
          ON b.source = cy.source AND b.yard = cy.yard AND b.published_at <= ${now}
        LEFT JOIN LATERAL (
          SELECT committed_at
          FROM inventory.crawl_publication
          WHERE source = cy.source AND yard = cy.yard AND committed_at <= ${now}
          ORDER BY day DESC
          LIMIT 1
        ) p ON true
        CROSS JOIN LATERAL (
          SELECT GREATEST(p.committed_at, b.published_at) AS yard_at
        ) pub
        WHERE NOT cy.is_independent OR cy.source_has_live OR pub.yard_at IS NOT NULL
        GROUP BY cy.source, cy.is_independent`,
    );

    const publications = new Map(
      rows.flatMap(({ source, publishedAt }) =>
        publishedAt === null ? [] : [[source, publishedAt] as const],
      ),
    );

    return activeIngestionSources.map((source) => {
      const at = publications.get(source);

      return {
        source,
        name: sourceDisplayNames[source],
        lastPublishedAt: at === undefined ? null : new Date(at).toISOString(),
        fresh: at !== undefined && now - at <= sourceStaleAfterHours * 3_600_000,
      };
    });
  });

type SourceReading = Effect.Success<ReturnType<typeof readSourceHealth>>[number];

export function aggregateSourceHealth(
  readings: readonly SourceReading[],
  pausedSources: ReadonlySet<IngestionSource>,
) {
  const runnable = readings.filter(({ source }) => !pausedSources.has(source));
  const checked = runnable.length;
  const outageAfterStale = outageAfter(checked);

  const stale = runnable.flatMap(({ source, name, lastPublishedAt, fresh }) =>
    fresh ? [] : [{ source, name, lastPublishedAt }],
  );

  const status =
    stale.length === 0 ? "healthy" : stale.length < outageAfterStale ? "degraded" : "stale";

  return {
    status,
    staleAfterHours: sourceStaleAfterHours,
    checked,
    outageAfterStale,
    paused: readings.flatMap(({ source }) => (pausedSources.has(source) ? [source] : [])),
    stale,
  };
}

export function providerHealth(source: IngestionSource, readings: readonly SourceReading[]) {
  return (
    readings.find((reading) => reading.source === source) ?? {
      source,
      name: sourceDisplayNames[source],
      fresh: false,
      retired: true,
      lastPublishedAt: null,
    }
  );
}
