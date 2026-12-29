import { Schema } from "effect";
import {
  DirectoryGroup,
  YardDirectoryCapture,
  positiveCount,
  timestamp,
  yardDirectory,
} from "./yard-directory.ts";
import { YardFreshness } from "./yard-freshness.ts";
import { YardPath } from "./yard-path.ts";

export const ArrivalGroup = Schema.Struct({
  source: Schema.NonEmptyString,
  locationCode: Schema.optionalKey(Schema.NonEmptyString),
  state: Schema.String,
  available: Schema.NullOr(Schema.String),
  observed: Schema.NullOr(timestamp),
  count: positiveCount,
});

/** Whether a car reached its yard in the week before `now`, by the yard's date or else ours. */
export function arrivedThisWeek(
  { available, observed }: { available: string | null; observed: number | null },
  now: number,
) {
  const yardDate = available === null ? NaN : Date.parse(available);
  const at = Number.isFinite(yardDate) ? yardDate : observed;

  return at !== null && at >= now - 7 * 86_400_000 && at <= now;
}

export const RegionCapture = Schema.Struct({
  ...YardDirectoryCapture.fields,
  arrivals: Schema.Array(ArrivalGroup),
});

export const RegionPages = Schema.Struct({
  latest: Schema.NullOr(timestamp),
  current: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  stale: Schema.NullOr(Schema.String),
  regions: Schema.Array(
    Schema.Struct({
      ...DirectoryGroup.fields,
      weekly: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    }),
  ),
});

export function regionPages(
  capture: typeof RegionCapture.Type,
  hiddenYardKeys?: ReadonlySet<string>,
) {
  const directory = yardDirectory(capture);
  const counts = new Map<string, number>();

  for (const row of capture.arrivals) {
    const yardHidden =
      row.locationCode !== undefined
        ? directory.isYardHidden(row.source, row.locationCode) ||
          Boolean(hiddenYardKeys?.has(YardFreshness.yardKey(row.source, row.locationCode)))
        : directory.hidden.has(row.source);

    if (yardHidden || row.source === "brandywine" || row.source === "upullitne") continue;

    if (arrivedThisWeek(row, capture.capturedAt))
      counts.set(row.state, (counts.get(row.state) ?? 0) + row.count);
  }

  const regions = YardPath.byRegion(directory.routed).map(({ region, yards }) => ({
    name: region.name,
    slug: region.slug,
    weekly: counts.get(region.abbr) ?? 0,
    ...directory.publishGroup(yards),
  }));

  const { latest, current, stale } = directory.publishGroup(directory.routed);

  return { latest, current, stale, regions };
}
