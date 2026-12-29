import type { ModelDetail } from "@junkyard-index/inventory/model-detail";
import { YardListing } from "@junkyard-index/inventory/yard-listing";
import { YardFreshness } from "@junkyard-index/inventory/yard-freshness";
import { neededForList, standInFor } from "../components/stand-in/stand-in-for.ts";
import { count, date, plural } from "./inventory-format.ts";

export type ModelPage = typeof ModelDetail.Type;

export type ModelYard = ModelPage["yards"][number];

export const years = (range: { minYear: number; maxYear: number }) =>
  range.minYear === range.maxYear ? String(range.minYear) : range.minYear + " to " + range.maxYear;

const compactYears = (range: { minYear: number; maxYear: number }) =>
  range.minYear === range.maxYear ? String(range.minYear) : range.minYear + "-" + range.maxYear;

export function yardLabel(yard: ModelYard, now: number) {
  return yard.checkUnknown
    ? "Last check unknown"
    : YardFreshness.staleLabel(yard.checkedAt ?? yard.publishedAt, now);
}

export function describeModel(page: ModelPage, now: number) {
  const { model, yards } = page;

  const latest = yards.reduce<number | null>((last, y) => {
    const at = y.checkedAt ?? y.publishedAt;

    return at === null ? last : Math.max(last ?? at, at);
  }, null);

  const current = yards.filter((y) => {
    const at = y.checkedAt ?? y.publishedAt;

    return at !== null && !YardFreshness.isStaleLabel(at, now);
  }).length;

  const name = model.title;
  const yearRange = compactYears(model);
  const title = `${name} Junkyard Inventory: ${count(model.count)} in Stock (${yearRange})`;

  const description =
    plural(model.count, `${name} vehicle`, `${name} vehicles`) +
    ` (${yearRange}) at ` +
    plural(yards.length, "salvage yard", "salvage yards") +
    ". See newest arrivals, photos, VINs, and yard row numbers." +
    (latest === null ? "" : " Updated " + date(latest) + ".");

  return { title, description, latest, current, stale: YardFreshness.staleLabel(latest, now) };
}

export function modelRegions(yards: readonly ModelYard[]) {
  const groups = new Map<string, ModelYard[]>();

  for (const yard of yards) {
    const group = groups.get(yard.region.name);

    if (group) group.push(yard);
    else groups.set(yard.region.name, [yard]);
  }

  return [...groups.entries()].sort(([left], [right]) => left.localeCompare(right));
}

/** The newest cars on a model page, each with its yard and the drawing it needs. */
export function modelArrivals(page: ModelPage) {
  const byYard = new Map(page.yards.map((y) => [y.source + ":" + y.code, y]));

  const arrivals = page.arrivals
    .map((row) => ({
      row,
      vehicle: YardListing.vehicle(row),
      yard: byYard.get(row.source + ":" + row.location_code),
    }))
    .sort((a, b) => YardListing.newestFirst(a.vehicle, b.vehicle));

  const bodyTypes = new Map(Object.entries(page.bodyTypes ?? {}));

  const standIns = new Map(
    arrivals.flatMap(({ vehicle, row }) => {
      const standIn = standInFor(
        vehicle,
        { source: row.source, code: row.location_code, state: row.state_abbr },
        bodyTypes,
      );

      return standIn ? [[vehicle.id, standIn] as const] : [];
    }),
  );

  return {
    arrivals,
    standIns,
    drawings: neededForList(
      arrivals.map(({ vehicle }) => vehicle),
      standIns,
    ),
  };
}
