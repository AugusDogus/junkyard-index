import { Schema } from "effect";
import { activeIngestionSources, IngestionSource } from "./source.ts";

const timestamp = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const SourcePublications = Schema.Array(
  Schema.Struct({
    source: IngestionSource,
    publishedAt: Schema.NullOr(timestamp),
  }),
);

export const VisibilityCapture = Schema.Struct({
  capturedAt: timestamp,
  ownerHidden: Schema.Array(IngestionSource),
  publications: SourcePublications.check(Schema.isMinLength(1)),
});

const hour = 3_600_000;

export function catalogVisibility(
  capturedAt: number,
  publications: readonly { source: string; publishedAt: number | null }[],
  ownerHidden: readonly string[],
) {
  const published = new Map(publications.map((row) => [row.source, row.publishedAt]));
  const hidden = new Set(ownerHidden);
  const expired = [];
  let stale = 0;
  let latest: number | null = null;

  for (const source of activeIngestionSources) {
    const at = published.get(source);

    if (at == null || capturedAt - at > 36 * hour) stale++;

    if (at == null || capturedAt - at > 7 * 24 * hour) expired.push(source);

    if (at != null && (latest === null || at > latest)) latest = at;
  }

  // A widespread ingestion outage holds automatically hidden inventory on the site.
  if (stale < Math.ceil(activeIngestionSources.length * 0.2))
    for (const source of expired) hidden.add(source);

  return { hidden, latest };
}
