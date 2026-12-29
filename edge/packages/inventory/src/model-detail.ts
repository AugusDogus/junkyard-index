import { Schema } from "effect";
import { BodyTypeName } from "./body-type.ts";
import { MakePages } from "./make-pages.ts";
import { Vehicle } from "./projection.ts";
import { YardListing, YardListingRow } from "./yard-listing.ts";
import { VehicleName } from "./vehicle-name.ts";

const text = Schema.NonEmptyString;
const date = Schema.NullOr(Schema.Int);

export const ModelYardContext = Schema.Struct({
  yard: Schema.Struct({
    source: text,
    code: text,
    headline: text,
    city: Schema.String,
    state: Schema.String,
    path: Schema.Struct({
      href: text,
      region: Schema.Struct({ name: text, country: Schema.Literals(["US", "CA"]) }),
    }),
  }),
  checkedAt: date,
  checkUnknown: Schema.Boolean,
});

const model = MakePages.value.fields.models.value;
const sibling = Schema.Struct({ slug: text, name: text, count: Schema.Int });

const modelYard = Schema.Struct({
  source: text,
  code: text,
  name: text,
  city: Schema.String,
  state: Schema.String,
  region: ModelYardContext.fields.yard.fields.path.fields.region,
  href: text,
  count: Schema.Int,
  minYear: Schema.Int,
  maxYear: Schema.Int,
  publishedAt: date,
  checkedAt: date,
  checkUnknown: Schema.Boolean,
});

/** What a model page shows of a car: its yard listing, and which yard has it. */
export const ModelArrival = Schema.Struct({
  ...YardListingRow.fields,
  source: Vehicle.fields.source,
  location_code: Vehicle.fields.location_code,
  state_abbr: Vehicle.fields.state_abbr,
});

type Arrival = typeof ModelArrival.Type;

export const ModelDetail = Schema.Struct({
  make: Schema.Struct({ name: text, slug: text }),
  model,
  siblings: Schema.Array(sibling),
  yards: Schema.Array(modelYard),
  arrivals: Schema.Array(ModelArrival),
  /** Shapes of the arrivals by VIN, null when unknown. */
  bodyTypes: Schema.optionalKey(Schema.Record(Schema.String, Schema.NullOr(BodyTypeName))),
});

const shown = 24;

/** All that decides whether a model page shows a car, so the car itself can be held elsewhere. */
interface Candidate {
  readonly vin: string;
  readonly date: number;
  readonly photo: boolean;
}

export interface RankedArrival extends Candidate {
  /** Its place among its own yard's cars, so one yard does not fill the page. */
  readonly rank: number;
}

export const arrivalCandidate = (row: typeof YardListingRow.Type): Candidate => ({
  vin: row.vin,
  date: YardListing.arrival(row).addedAt,
  photo: Boolean(row.image_url?.trim()),
});

const newest = (a: Candidate, b: Candidate) => b.date - a.date || a.vin.localeCompare(b.vin);

function best<Entry extends RankedArrival>(entries: readonly Entry[]) {
  return entries
    .toSorted((a, b) => Number(b.photo) - Number(a.photo) || a.rank - b.rank || newest(a, b))
    .slice(0, shown);
}

/** One yard's cars of one model that a page could show. */
export function rankArrivals<Car extends Candidate>(cars: readonly Car[]) {
  const ranks = { photo: 0, none: 0 };

  return best(
    cars.toSorted(newest).map((car) => ({ ...car, rank: ranks[car.photo ? "photo" : "none"]++ })),
  );
}

/** The cars worth showing from two sets of yards, given each set's own. */
export const mergeArrivals = <Left extends RankedArrival, Right extends RankedArrival>(
  left: readonly Left[],
  right: readonly Right[],
) => best<Left | Right>([...left, ...right]);

/** How many cars of a model each yard has, by `source:code`. */
export type ModelTotals = ReadonlyMap<
  string,
  { readonly count: number; readonly minYear: number; readonly maxYear: number }
>;

function rankedYards(
  totals: ModelTotals,
  contexts: ReadonlyMap<string, typeof ModelYardContext.Type>,
  make: string,
  modelSlug: string,
  publications: ReadonlyMap<string, number | null>,
) {
  return [...totals]
    .flatMap(([id, total]) => {
      const ctx = contexts.get(id);

      if (!ctx) return [];
      const { yard: y } = ctx;

      return [
        {
          ...total,
          source: y.source,
          code: y.code,
          name: y.headline,
          city: y.city,
          state: y.state,
          region: y.path.region,
          href: y.path.href + "/make/" + make + "/model/" + modelSlug,
          publishedAt: publications.get(y.source) ?? null,
          checkedAt: ctx.checkedAt,
          checkUnknown: ctx.checkUnknown,
        },
      ];
    })
    .sort(
      (a, b) =>
        b.count - a.count || a.code.localeCompare(b.code) || a.source.localeCompare(b.source),
    );
}

export function vehicleModelKey(row: Pick<typeof Vehicle.Type, "make" | "model">) {
  const make = VehicleName.makeKey(row.make);
  const modelKey = VehicleName.modelKey(row.make, row.model);

  return make && modelKey ? JSON.stringify([make, modelKey]) : null;
}

export function modelDetail(
  make: (typeof MakePages.Type)[number],
  entry: typeof model.Type,
  totals: ModelTotals,
  arrivals: readonly Arrival[],
  contexts: ReadonlyMap<string, typeof ModelYardContext.Type>,
  publications: ReadonlyMap<string, number | null>,
): typeof ModelDetail.Type | null {
  let cars = 0;
  let firstYear = Infinity;
  let lastYear = -Infinity;

  for (const { count, minYear, maxYear } of totals.values()) {
    cars += count;
    firstYear = Math.min(firstYear, minYear);
    lastYear = Math.max(lastYear, maxYear);
  }

  if (cars !== entry.count || firstYear !== entry.minYear || lastYear !== entry.maxYear)
    return null;

  return {
    make: { name: make.name, slug: make.slug },
    model: entry,
    siblings: make.models
      .filter((m) => m.slug !== entry.slug)
      .slice(0, 12)
      .map(({ count, name, slug }) => ({ count, name, slug })),
    yards: rankedYards(totals, contexts, make.slug, entry.slug, publications),
    arrivals,
  };
}
