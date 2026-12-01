import { arioDate, arioVehicle, type AutoRecyclerGeo, type ArioGroup } from "./ario.ts";
import { freshAddition, selectFeed } from "./selection.ts";
import type { ArioCustomerYard } from "./yards.ts";

export function splitArioWindow(
  configs: readonly ArioCustomerYard[],
  offset: number,
  group: ArioGroup,
) {
  const expected = new Set<string>(configs.map((yard) => yard.slug));

  if (
    group.yards_meta.length !== expected.size ||
    group.items.some((entry) => !expected.has(entry.yard))
  )
    throw new Error("Ario response differs from the requested yard set");

  return configs.map((yard) => {
    const metas = group.yards_meta.filter((entry) => entry.yard === yard.slug);
    const meta = metas[0];
    const items = group.items.filter((entry) => entry.yard === yard.slug);

    if (!meta || metas.length !== 1 || items.length !== meta.returned || items.length > 100)
      throw new Error("Incomplete Ario rank metadata: " + yard.slug);
    let rank = offset;

    for (const entry of items) {
      if (
        entry.yard_id !== yard.id ||
        entry.item_rank <= rank ||
        entry.item_rank > offset + 100 ||
        entry.total_yard_inventory !== meta.total_matching
      )
        throw new Error("Contradictory Ario rank or physical yard: " + yard.slug);
      rank = entry.item_rank;
    }

    return { yard, offset, total: meta.total_matching, items };
  });
}

export type ArioWindow = ReturnType<typeof splitArioWindow>[number];

export function assessArioYard(
  yard: ArioCustomerYard,
  geo: AutoRecyclerGeo,
  windows: readonly ArioWindow[],
  closing: ArioWindow,
  legacyNewest: number | null,
  asOf: number,
) {
  const opening = windows[0];

  if (
    !opening ||
    opening.offset !== 0 ||
    closing.offset !== 0 ||
    closing.yard.id !== yard.id ||
    windows.length !== Math.max(1, Math.ceil(opening.total / 100))
  )
    throw new Error("Incomplete Ario census: " + yard.slug);
  const vehicles = [];
  const seen = new Set<string>();
  const ids = new Set<string>();
  let newest = -Infinity;
  let active = 0;
  let dated = 0;
  let rejected = 0;
  let duplicates = 0;

  let changed =
    closing.total !== opening.total ||
    JSON.stringify(closing.items) !== JSON.stringify(opening.items);

  for (const [index, window] of windows.entries()) {
    if (window.yard.id !== yard.id || window.offset !== index * 100)
      throw new Error("Missing or foreign Ario rank window: " + yard.slug);

    if (window.total !== opening.total) changed = true;

    for (const entry of window.items) {
      if (ids.has(entry.id)) throw new Error("Repeated Ario item: " + yard.slug);
      ids.add(entry.id);

      if (entry.ario_date_removed) continue;
      active++;

      if (arioDate(entry)) dated++;
      const vehicle = arioVehicle(yard, geo, entry);

      if (!vehicle) {
        rejected++;
        continue;
      }

      if (seen.has(vehicle.vin)) {
        duplicates++;
        continue;
      }

      seen.add(vehicle.vin);
      vehicles.push(vehicle);
      const addition = Date.parse(vehicle.availableDate ?? "");

      if (freshAddition(addition, asOf)) newest = Math.max(newest, addition);
    }
  }

  if (!changed && active > 0 && !dated) throw new Error("No Ario addition dates: " + yard.slug);
  const selected = selectFeed(newest, legacyNewest, asOf);
  const minimum = "minimumInventory" in yard ? yard.minimumInventory : 0;

  const preserved =
    changed ||
    (selected === "ario" &&
      (vehicles.length < minimum || rejected > active * 0.1 || duplicates > active * 0.25));

  const selection = preserved ? "quarantined" : selected;
  const published = selection === "ario";

  return {
    selection,
    changed,
    geo,
    vehicles: published ? vehicles : [],
    processed: opening.total,
    excluded: published ? opening.total - active : opening.total,
    rejected: published ? rejected : 0,
    duplicates: published ? duplicates : 0,
  };
}
