import { Struct } from "effect";
import { Vehicle } from "./projection.ts";
import { VehicleName } from "./vehicle-name.ts";
import { VehicleCardDetails } from "./vehicle-card-details.ts";
import { VehicleEngine } from "./vehicle-engine.ts";
import { VehicleKey } from "./vehicle-key.ts";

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
    "last_seen_at",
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
    id: VehicleKey.publicId(row.vin),
    vin: VehicleKey.displayVin(row.vin) ?? "",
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
    lastSeenAt: row.last_seen_at ?? null,
    ...arrival(row),
  };
}

type Arrival = { readonly id: string; readonly addedAt: number };

function newestFirst(a: Arrival, b: Arrival) {
  return b.addedAt - a.addedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

// A yard repeats a few dozen makes across thousands of cars. Name each spelling once.
function makeNames() {
  const known = new Map<string, { name: string; key: ReturnType<typeof VehicleName.makeKey> }>();

  return (spelling: string) => {
    let make = known.get(spelling);

    if (!make) {
      const name = VehicleName.makeName(spelling);
      make = { name, key: VehicleName.makeKey(name) };
      known.set(spelling, make);
    }

    return make;
  };
}

function matches(
  row: typeof YardListingRow.Type,
  make: ReturnType<ReturnType<typeof makeNames>>,
  scope: YardListingScope,
) {
  if (scope.kind === "yard") return true;

  if (make.key !== scope.makeKey) return false;

  return (
    scope.kind === "make" ||
    VehicleName.modelKey(make.name, VehicleName.modelName(row.make, row.model)) === scope.modelKey
  );
}

function page(
  rows: readonly (typeof YardListingRow.Type)[],
  scope: YardListingScope,
  number: number,
) {
  const makeOf = makeNames();

  // Only the cars on this page need their display fields.
  const listed = rows
    .flatMap((row) =>
      row.missing_since_at === null && matches(row, makeOf(row.make), scope)
        ? [{ row, id: VehicleKey.publicId(row.vin), addedAt: arrival(row).addedAt }]
        : [],
    )
    .sort(newestFirst);

  const pageCount = scope.kind === "model" ? 1 : Math.max(1, Math.ceil(listed.length / pageSize));

  if (!Number.isSafeInteger(number) || number < 1 || number > pageCount) return null;

  if (scope.kind !== "yard" && listed.length === 0) return null;
  const firstIndex = (number - 1) * pageSize;
  const shown = scope.kind === "model" ? listed : listed.slice(firstIndex, firstIndex + pageSize);

  return {
    page: number,
    pageCount,
    firstIndex,
    total: listed.length,
    vehicles: shown.map(({ row }) => vehicle(row)),
  };
}

function display(
  rows: readonly (typeof YardListingRow.Type)[],
  scope: YardListingScope,
  now: number,
  catalog: readonly { key: string; slug: string }[],
  timeZone = "UTC",
) {
  const makeOf = makeNames();
  const groups = new Map<string, Map<string, number>>();

  let total = 0,
    newAtYard = 0,
    newInScope = 0;

  for (const row of rows) {
    if (row.missing_since_at !== null) continue;
    total++;
    const make = makeOf(row.make);

    if (make.key) {
      const spellings = groups.get(make.key) ?? new Map<string, number>();
      spellings.set(make.name, (spellings.get(make.name) ?? 0) + 1);
      groups.set(make.key, spellings);
    }

    const { addedBy, addedAt } = arrival(row);

    if (
      VehicleCardDetails.isNewYardArrival({
        addedBy,
        addedAt,
        badgesUntil: now,
        stale: null,
        timeZone,
      })
    ) {
      newAtYard++;

      if (matches(row, make, scope)) newInScope++;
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
