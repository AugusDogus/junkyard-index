import { Schema } from "effect";
import { DirectoryCapture, DirectoryMetadata, resolveDirectoryYard } from "./directory-catalog.ts";
import { IngestionSource } from "./source.ts";
import { catalogVisibility } from "./source-visibility.ts";
import { YardFreshness } from "./yard-freshness.ts";
import { YardName } from "./yard-name.ts";
import { YardPath } from "./yard-path.ts";
import { YardService } from "./yard-service.ts";

export const timestamp = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
export const positiveCount = Schema.Int.check(Schema.isGreaterThan(0));

const Yard = Schema.Struct({
  source: Schema.NonEmptyString,
  code: Schema.NonEmptyString,
  name: Schema.String,
  city: Schema.String,
  state: Schema.String,
  metadata: Schema.NullOr(DirectoryMetadata),
  inventoryUrl: Schema.NullOr(Schema.String),
  count: positiveCount,
  check: Schema.NullOr(Schema.Struct({ at: Schema.NullOr(timestamp) })),
});

export const YardDirectoryCapture = Schema.Struct({
  capturedAt: timestamp,
  yards: Schema.NonEmptyArray(Yard),
  publications: DirectoryCapture.fields.publications,
  ownerHidden: DirectoryCapture.fields.ownerHidden,
});

const region = Schema.Struct({
  name: Schema.NonEmptyString,
  country: Schema.Literals(["US", "CA"]),
});

const listed = Schema.Struct({
  name: Schema.NonEmptyString,
  href: Schema.String.check(Schema.isPattern(/^\/junkyards\/[a-z0-9-]+\/[a-z0-9-]+$/u)),
  city: Schema.String,
  state: Schema.String,
  region,
  count: positiveCount,
  service: Schema.NullOr(Schema.String),
  checkedLabel: Schema.NullOr(Schema.String),
});

export const DirectoryGroup = Schema.Struct({
  name: Schema.NonEmptyString,
  slug: Schema.String.check(Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u)),
  latest: Schema.NullOr(timestamp),
  current: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  stale: Schema.NullOr(Schema.String),
  yards: Schema.NonEmptyArray(listed),
});

const isSource = Schema.is(IngestionSource);

export function yardDirectory(capture: typeof YardDirectoryCapture.Type) {
  const dates = new Map(
    capture.publications.map(({ source, publishedAt }) => [source, publishedAt]),
  );

  const confirmations = capture.yards.map((yard) => ({
    source: yard.source,
    code: yard.code,
    confirmedAt: yard.check !== null ? yard.check.at : (dates.get(yard.source) ?? null),
  }));

  const visibility = catalogVisibility(
    capture.capturedAt,
    capture.publications,
    capture.ownerHidden,
    confirmations,
  );

  const yards = capture.yards.flatMap((yard) =>
    !visibility.isYardHidden(yard.source, yard.code) &&
    yard.source !== "brandywine" &&
    yard.source !== "upullitne"
      ? [resolveDirectoryYard(yard)]
      : [],
  );

  const paths = YardPath.assign(yards);

  const routed = yards.flatMap((yard) => {
    const path = paths.get(YardPath.key(yard));

    return path ? [{ ...yard, path, headline: YardName.headline(yard.name, yard.operator) }] : [];
  });

  const publishGroup = (members: typeof routed) => {
    let latest: number | null = null;
    let current = 0;

    const published = [];

    for (const yard of members) {
      const at = yard.check !== null ? yard.check.at : (dates.get(yard.source) ?? null);

      if (at !== null) {
        latest = Math.max(latest ?? at, at);

        if (!YardFreshness.isStaleLabel(at, capture.capturedAt)) current++;
      }

      const checkedLabel =
        yard.check?.at === null
          ? "Last check unknown"
          : YardFreshness.staleLabel(at, capture.capturedAt);

      published.push({
        name: yard.headline,
        href: yard.path.href,
        city: yard.city,
        state: yard.state,
        region: { name: yard.path.region.name, country: yard.path.region.country },
        count: yard.count,
        service: isSource(yard.source)
          ? YardService.label(YardService.resolve(yard.source, yard.code))
          : null,
        checkedLabel,
      });
    }

    return {
      current,
      latest,
      stale: YardFreshness.staleLabel(latest, capture.capturedAt),
      yards: published,
    };
  };

  return {
    routed,
    publishGroup,
    hidden: visibility.hidden,
    hiddenYardKeys: visibility.hiddenYardKeys,
    isYardHidden: visibility.isYardHidden,
  };
}
