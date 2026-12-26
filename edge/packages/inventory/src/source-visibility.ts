import { Schema } from "effect";
import { IngestionSource } from "./source.ts";
import { YardFreshness, type YardConfirmation } from "./yard-freshness.ts";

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

export function catalogVisibility(
  capturedAt: number,
  publications: readonly { source: string; publishedAt: number | null }[],
  ownerHidden: readonly string[],
  yards?: readonly YardConfirmation[],
  sourcesWithFreshYards?: ReadonlySet<string>,
) {
  const evaluated = YardFreshness.evaluateVisibility({
    capturedAt,
    publications,
    ownerHidden,
    ...(yards ? { yards } : undefined),
    ...(sourcesWithFreshYards ? { sourcesWithFreshYards } : undefined),
  });

  return {
    hidden: evaluated.hiddenSources,
    hiddenYards: evaluated.hiddenYards,
    hiddenYardKeys: evaluated.hiddenYardKeys,
    isYardHidden: evaluated.isYardHidden,
    outageGuardActive: evaluated.outageGuardActive,
    latest: evaluated.latest,
  };
}
