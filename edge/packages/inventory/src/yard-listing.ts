import type { Vehicle } from "./projection.ts";
import { VehicleName } from "./vehicle-name.ts";
import { VehicleEngine } from "./vehicle-engine.ts";

export type YardListingScope =
  | { kind: "yard" }
  | { kind: "make"; makeKey: string }
  | { kind: "model"; makeKey: string; modelKey: string };

const pageSize = 100;
const text = (value: string | null) => value?.trim() || null;

function arrival(row: typeof Vehicle.Type) {
  const yardDate = row.available_date ? Date.parse(row.available_date) : NaN;

  if (Number.isFinite(yardDate)) return { addedBy: "yard" as const, addedAt: yardDate };

  if (row.observed_arrival_at !== null)
    return { addedBy: "observed" as const, addedAt: row.observed_arrival_at };

  return { addedBy: "first-seen" as const, addedAt: row.first_seen_at };
}

function vehicle(row: typeof Vehicle.Type) {
  return {
    vin: row.vin,
    year: row.year,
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

function matches(row: ReturnType<typeof vehicle>, scope: YardListingScope) {
  if (scope.kind === "yard") return true;

  if (VehicleName.makeKey(row.make) !== scope.makeKey) return false;

  return scope.kind === "make" || VehicleName.modelKey(row.make, row.model) === scope.modelKey;
}

function page(rows: readonly (typeof Vehicle.Type)[], scope: YardListingScope, number: number) {
  const vehicles = rows
    .flatMap((row) => {
      if (row.missing_since_at !== null) return [];
      const value = vehicle(row);

      return matches(value, scope) ? [value] : [];
    })
    .sort((a, b) => b.addedAt - a.addedAt || (a.vin < b.vin ? -1 : a.vin > b.vin ? 1 : 0));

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

export const YardListing = { page, vehicle } as const;
