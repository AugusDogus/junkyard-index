import { Schema } from "effect";
import {
  DirectoryGroup,
  YardDirectoryCapture,
  positiveCount,
  timestamp,
  yardDirectory,
} from "./yard-directory.ts";
import { YardPath } from "./yard-path.ts";

export const ArrivalGroup = Schema.Struct({
  source: Schema.NonEmptyString,
  state: Schema.String,
  available: Schema.NullOr(Schema.String),
  observed: Schema.NullOr(timestamp),
  count: positiveCount,
});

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

export function regionPages(capture: typeof RegionCapture.Type) {
  const directory = yardDirectory(capture);
  const cutoff = capture.capturedAt - 7 * 86_400_000;
  const counts = new Map<string, number>();

  for (const row of capture.arrivals) {
    if (
      directory.hidden.has(row.source) ||
      row.source === "brandywine" ||
      row.source === "upullitne"
    )
      continue;
    const yardDate = row.available === null ? NaN : Date.parse(row.available);
    const at = Number.isFinite(yardDate) ? yardDate : row.observed;

    if (at !== null && at >= cutoff && at <= capture.capturedAt)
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
