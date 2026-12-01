import { and, asc, eq, gte, inArray, isNull } from "drizzle-orm";
import type { LibSQLDatabase } from "drizzle-orm/libsql";
import { HiddenSources } from "~/lib/hidden-source";
import type { IngestionSource } from "~/lib/ingestion-source";
import { VehicleDestination } from "~/lib/vehicle-destination";
import { vehicle, yardInventory } from "~/schema";
import type { LinkSample } from "./provider-link-check";
import type { UnlinkedRow } from "./provider-link-status";

/** Live vehicles checked per source each day. */
const SAMPLES_PER_SOURCE = 3;
const MAKE_LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";

export type YardRow = {
  readonly source: string;
  readonly locationCode: string;
};

/** One vehicle to read: the first live one at the yard whose make sorts at
 * or after `makeFrom`, so each day's picks differ. */
export type SamplePick = {
  readonly source: IngestionSource;
  readonly locationCode: string;
  readonly makeFrom: string;
};

/** What the monitor does with a source today. */
export type SourcePlan =
  | {
      readonly source: IngestionSource;
      readonly status: "check";
      readonly samples: readonly LinkSample[];
      /** Sampled rows that show no usable link: broken, and counted. */
      readonly unlinked: readonly UnlinkedRow[];
    }
  | {
      readonly source: IngestionSource;
      readonly status: "skipped";
      /** `intentionally_unlinked`: every sampled row has a link the site
       * withholds on purpose (vinplus Pocatello). */
      readonly reason: "hidden" | "no_live_vehicles" | "intentionally_unlinked";
    };

/**
 * Up to SAMPLES_PER_SOURCE picks per source: different yards spread across
 * a multi-yard source's list (rotating by `day`), or one or two yards
 * visited more than once, each visit from a different make letter.
 */
function plan(
  yards: readonly YardRow[],
  sources: readonly IngestionSource[],
  day: number,
): SamplePick[] {
  return sources.flatMap((source) => {
    const codes = yards
      .filter((yard) => yard.source === source)
      .map((yard) => yard.locationCode)
      .sort();
    const count = codes.length;
    if (count === 0) return [];
    const start = day % count;
    return Array.from({ length: SAMPLES_PER_SOURCE }, (_, index) => {
      const offset =
        count >= SAMPLES_PER_SOURCE
          ? Math.floor((index * count) / SAMPLES_PER_SOURCE)
          : index;
      return {
        source,
        locationCode: codes[(start + offset) % count] ?? "",
        makeFrom:
          MAKE_LETTERS[(day * 7 + index * 9) % MAKE_LETTERS.length] ?? "A",
      };
    });
  });
}

const VEHICLE_COLUMNS = {
  vin: vehicle.vin,
  year: vehicle.year,
  make: vehicle.make,
  model: vehicle.model,
  stockNumber: vehicle.stockNumber,
  locationCode: vehicle.locationCode,
  locationName: vehicle.locationName,
  detailsUrl: vehicle.detailsUrl,
};

/** One pick's vehicle, read through `vehicle_yard_make_live_idx`: about one
 * row read. With `makeFrom` null, the yard's first live vehicle. */
function vehicleQuery(
  database: LibSQLDatabase,
  pick: Pick<SamplePick, "source" | "locationCode"> & {
    makeFrom: string | null;
  },
) {
  return database
    .select(VEHICLE_COLUMNS)
    .from(vehicle)
    .where(
      and(
        eq(vehicle.source, pick.source),
        eq(vehicle.locationCode, pick.locationCode),
        isNull(vehicle.missingSinceAt),
        pick.makeFrom === null ? undefined : gte(vehicle.make, pick.makeFrom),
      ),
    )
    .orderBy(asc(vehicle.make), asc(vehicle.model))
    .limit(1);
}

type VehicleRow = Awaited<ReturnType<typeof vehicleQuery>>[number];

async function readPicks(
  database: LibSQLDatabase,
  picks: readonly (Pick<SamplePick, "source" | "locationCode"> & {
    makeFrom: string | null;
  })[],
): Promise<(VehicleRow | undefined)[]> {
  const [first, ...rest] = picks.map((pick) => vehicleQuery(database, pick));
  if (first === undefined) return [];
  const results = await database.batch([first, ...rest]);
  return results.map((rows) => rows[0]);
}

/**
 * Today's plan for each of `sources`: hidden sources are skipped (no page
 * shows their links), and every other source's picks are read in two
 * batched requests (about one row each, plus a retry from the yard's first
 * make when no make sorts after the pick's letter) and resolved to the link
 * their rows show through `VehicleDestination.forSite`, as pages do.
 */
async function load(
  database: LibSQLDatabase,
  params: {
    sources: readonly IngestionSource[];
    hidden: HiddenSources;
    day: number;
  },
): Promise<SourcePlan[]> {
  const shown = params.sources.filter(
    (source) => !HiddenSources.has(params.hidden, source),
  );
  const yards =
    shown.length === 0
      ? []
      : await database
          .select({
            source: yardInventory.source,
            locationCode: yardInventory.locationCode,
          })
          .from(yardInventory)
          .where(inArray(yardInventory.source, shown));
  const picks = plan(yards, shown, params.day);
  const seeded = await readPicks(database, picks);
  const retries = picks.filter((_, index) => seeded[index] === undefined);
  const retried = await readPicks(
    database,
    retries.map((pick) => ({ ...pick, makeFrom: null })),
  );
  const rows = new Map<IngestionSource, VehicleRow[]>();
  let retry = 0;
  picks.forEach((pick, index) => {
    const row = seeded[index] ?? retried[retry++];
    if (row === undefined) return;
    const list = rows.get(pick.source) ?? [];
    if (!list.some((seen) => seen.vin === row.vin)) list.push(row);
    rows.set(pick.source, list);
  });

  return params.sources.map((source): SourcePlan => {
    if (HiddenSources.has(params.hidden, source))
      return { source, status: "skipped", reason: "hidden" };
    const found = rows.get(source) ?? [];
    if (found.length === 0)
      return { source, status: "skipped", reason: "no_live_vehicles" };
    const samples: LinkSample[] = [];
    const unlinked: UnlinkedRow[] = [];
    for (const row of found) {
      const destination = VehicleDestination.forSite(
        { source, detailsUrl: row.detailsUrl },
        params.hidden,
      );
      if (destination.kind !== "unavailable") {
        samples.push({
          source,
          vin: row.vin,
          stockNumber: row.stockNumber,
          year: row.year,
          make: row.make,
          model: row.model,
          locationCode: row.locationCode,
          locationName: row.locationName,
          destination: { kind: destination.kind, href: destination.href },
        });
      } else if (!hasWebLink(row.detailsUrl)) {
        // No stored link at all: a connector or transform stopped saving it.
        unlinked.push({
          vin: row.vin,
          locationCode: row.locationCode,
          locationName: row.locationName,
        });
      }
      // Otherwise the row has a link the site withholds on purpose.
    }
    return samples.length === 0 && unlinked.length === 0
      ? { source, status: "skipped", reason: "intentionally_unlinked" }
      : { source, status: "check", samples, unlinked };
  });
}

/** Whether a stored `details_url` is a web link at all. */
function hasWebLink(detailsUrl: string | null): boolean {
  const trimmed = detailsUrl?.trim() ?? "";
  return URL.canParse(trimmed) && /^https?:\/\//i.test(trimmed);
}

export const ProviderLinkSample = {
  SAMPLES_PER_SOURCE,
  plan,
  vehicleQuery,
  load,
} as const;
