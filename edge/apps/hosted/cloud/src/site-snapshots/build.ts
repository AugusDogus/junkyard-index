import { ChainPages, chainPages } from "@junkyard-index/inventory/chain-directory";
import {
  arrivedThisWeek,
  type ArrivalGroup,
  RegionPages,
  regionPages,
} from "@junkyard-index/inventory/region-directory";
import { catalogVisibility } from "@junkyard-index/inventory/source-visibility";
import { YardDirectoryCapture } from "@junkyard-index/inventory/yard-directory";
import { Effect, Schema } from "effect";
import type { SnapshotIndex } from "../yard-snapshots/format.ts";
import type { SnapshotReader } from "../yard-snapshots/reader.ts";
import type { SiteDirectory } from "../yard-snapshots/site-directory.ts";
import { eachYardCars } from "./yard-cars.ts";

/** The yards the public site lists at `now`, by the same rule search and yard pages use. */
function visibleYards(directory: SiteDirectory, now: number) {
  const visibility = catalogVisibility(
    now,
    directory.publications,
    directory.ownerHidden,
    directory.yards.length > 0 ? directory.yards : undefined,
  );

  return {
    hiddenYardKeys: visibility.hiddenYardKeys,
    yards: directory.yards.filter(
      ({ source, code }) =>
        !visibility.isYardHidden(source, code) && source !== "upullitne" && source !== "brandywine",
    ),
  };
}

/**
 * Builds every site-wide page's data from one yard index. It holds one yard's cars at a time and
 * keeps only what the pages show.
 */
export const buildSite = Effect.fnUntraced(function* (
  reader: SnapshotReader,
  index: SnapshotIndex,
  directory: SiteDirectory,
  now: number,
) {
  const visible = visibleYards(directory, now);

  const arrivals: (typeof ArrivalGroup.Type)[] = [];

  const { yards, fellBack, leftOut } = yield* eachYardCars(
    reader,
    index,
    visible.yards,
    (yard, cars) =>
      Effect.gen(function* () {
        let count = 0;

        yield* cars.each((row) => {
          const { available_date: available, observed_arrival_at: observed } = row;

          if (arrivedThisWeek({ available, observed }, now)) count += 1;
        });

        if (count > 0)
          arrivals.push({
            source: yard.source,
            locationCode: yard.code,
            state: yard.state,
            available: null,
            observed: now,
            count,
          });
      }),
  );

  const capture = yield* Schema.decodeUnknownEffect(YardDirectoryCapture)({
    capturedAt: now,
    publications: directory.publications,
    ownerHidden: directory.ownerHidden,
    yards,
  });

  return {
    fellBack,
    leftOut,
    directory: {
      regions: yield* Schema.decodeUnknownEffect(RegionPages)(
        regionPages({ ...capture, arrivals }, visible.hiddenYardKeys),
      ),
      chains: yield* Schema.decodeUnknownEffect(ChainPages)(chainPages(capture)),
    },
  };
});
