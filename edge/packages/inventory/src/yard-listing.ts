import { Struct } from "effect";
import { Vehicle } from "./projection.ts";
import { VehicleName } from "./vehicle-name.ts";
import { VehicleEngine } from "./vehicle-engine.ts";

export const YardListingRow = Vehicle.mapFields(
  Struct.pick([
    "vin",
    "year",
    "make",
    "model",
    "source_model",
    "trim",
    "engine",
    "color",
    "stock_number",
    "section",
    "row",
    "space",
    "image_url",
    "details_url",
    "available_date",
    "observed_arrival_at",
    "first_seen_at",
    "missing_since_at",
  ]),
);

export type YardListingScope =
  | { kind: "yard" }
  | { kind: "make"; makeKey: string }
  | { kind: "model"; makeKey: string; modelKey: string };

const pageSize = 100;
const text = (value: string | null) => value?.trim() || null;

function arrival(row: typeof YardListingRow.Type) {
  const yardDate = row.available_date ? Date.parse(row.available_date) : NaN;

  if (Number.isFinite(yardDate)) return { addedBy: "yard" as const, addedAt: yardDate };

  if (row.observed_arrival_at !== null)
    return { addedBy: "observed" as const, addedAt: row.observed_arrival_at };

  return { addedBy: "first-seen" as const, addedAt: row.first_seen_at };
}

function vehicle(row: typeof YardListingRow.Type) {
  return {
    vin: row.vin,
    year: row.year,
    title: [
      row.year,
      VehicleName.display(VehicleName.makeName(row.make)),
      VehicleName.display(VehicleName.modelName(row.make, row.model)),
      row.trim?.trim() && VehicleName.display(row.trim.trim()),
    ]
      .filter(Boolean)
      .join(" "),
    make: VehicleName.makeName(row.make),
    model: VehicleName.modelName(row.make, row.model),
    sourceModel: row.source_model,
    trim: text(row.trim),
    engine: VehicleEngine.normalize(text(row.engine)),
    color: text(row.color),
    stockNumber: text(row.stock_number),
    section: text(row.section),
    row: text(row.row),
    space: text(row.space),
    imageUrl: row.image_url,
    detailsUrl: row.details_url,
    ...arrival(row),
  };
}

function newestFirst(a: ReturnType<typeof vehicle>, b: ReturnType<typeof vehicle>) {
  return b.addedAt - a.addedAt || (a.vin < b.vin ? -1 : a.vin > b.vin ? 1 : 0);
}

function matches(row: ReturnType<typeof vehicle>, scope: YardListingScope) {
  if (scope.kind === "yard") return true;

  if (VehicleName.makeKey(row.make) !== scope.makeKey) return false;

  return scope.kind === "make" || VehicleName.modelKey(row.make, row.model) === scope.modelKey;
}

function page(
  rows: readonly (typeof YardListingRow.Type)[],
  scope: YardListingScope,
  number: number,
) {
  const vehicles = rows
    .flatMap((row) => {
      if (row.missing_since_at !== null) return [];
      const value = vehicle(row);

      return matches(value, scope) ? [value] : [];
    })
    .sort(newestFirst);

  const pageCount = scope.kind === "model" ? 1 : Math.max(1, Math.ceil(vehicles.length / pageSize));

  if (!Number.isSafeInteger(number) || number < 1 || number > pageCount) return null;

  if (scope.kind !== "yard" && vehicles.length === 0) return null;
  const firstIndex = (number - 1) * pageSize;

  return {
    page: number,
    pageCount,
    firstIndex,
    total: vehicles.length,
    vehicles: scope.kind === "model" ? vehicles : vehicles.slice(firstIndex, firstIndex + pageSize),
  };
}

function display(
  rows: readonly (typeof YardListingRow.Type)[],
  scope: YardListingScope,
  now: number,
  catalog: readonly { key: string; slug: string }[],
) {
  const groups = new Map<string, Map<string, number>>();

  let total = 0,
    newAtYard = 0,
    newInScope = 0;

  for (const row of rows) {
    if (row.missing_since_at !== null) continue;
    total++;
    const entry = vehicle(row);
    const key = VehicleName.makeKey(entry.make);

    if (key) {
      const spellings = groups.get(key) ?? new Map<string, number>();
      spellings.set(entry.make, (spellings.get(entry.make) ?? 0) + 1);
      groups.set(key, spellings);
    }

    if (
      entry.addedBy !== "first-seen" &&
      entry.addedAt >= now - 7 * 86400000 &&
      entry.addedAt <= now
    ) {
      newAtYard++;

      if (matches(entry, scope)) newInScope++;
    }
  }

  const makes = [...groups]
    .flatMap(([key, spellings]) => {
      const slug = catalog.find((m) => m.key === key)?.slug;

      return slug
        ? [
            {
              key,
              slug,
              name: VehicleName.makeName(VehicleName.preferredSpelling(spellings)),
              count: [...spellings.values()].reduce((sum, n) => sum + n, 0),
            },
          ]
        : [];
    })
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

  return { makes, weekly: newAtYard <= total * 0.8 ? newInScope : null };
}

export const YardListing = { page, vehicle, display, arrival, newestFirst } as const;
