import {
  activeIngestionSources,
  sourceDisplayNames,
  type IngestionSource,
} from "@junkyard-index/inventory/source";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { hasIndependentYards } from "../publication/source-policy.ts";

const sourceStaleAfterHours = 36;
const historyWindowMs = 14 * 24 * 3_600_000;
const independentSourcesJson = JSON.stringify(activeIngestionSources.filter(hasIndependentYards));

const Publication = Schema.Struct({
  source: Schema.String,
  publishedAt: Schema.Int,
});

export const readSourceHealth = (now: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // The imported per-yard census and native commits both prove an accepted publication.
    // The copied search visibility cache describes the legacy site, so it cannot pass this check.
    const since = now - historyWindowMs;

    const rows = yield* Schema.decodeUnknownEffect(Schema.Array(Publication))(
      yield* sql`SELECT source,
        CASE WHEN source IN (SELECT jsonb_array_elements_text(${independentSourcesJson}::jsonb)) THEN min(yard_at) ELSE max(yard_at) END::float8 AS "publishedAt"
        FROM (
          SELECT source,yard,max(published_at) AS yard_at FROM (
            SELECT source,yard,published_at FROM inventory.accepted_census_baseline
            WHERE published_at BETWEEN ${since} AND ${now}
            UNION ALL
            SELECT source,yard,committed_at AS published_at FROM inventory.crawl_publication
            WHERE committed_at BETWEEN ${since} AND ${now}
          ) accepted GROUP BY source,yard
        ) per_yard GROUP BY source`,
    );

    const publications = new Map(rows.map(({ source, publishedAt }) => [source, publishedAt]));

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

/** How many of `checked` have to fail before it is an outage and not a few bad ones. */
export const outageAfter = (checked: number) => Math.max(1, Math.ceil(checked * 0.2));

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
