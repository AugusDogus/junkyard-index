import { Schema } from "effect";
import { BodyTypeName } from "./body-type.ts";
import { MakePages } from "./make-pages.ts";
import { Vehicle } from "./projection.ts";
import { YardListing } from "./yard-listing.ts";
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

export const ModelDetail = Schema.Struct({
  make: Schema.Struct({ name: text, slug: text }),
  model,
  siblings: Schema.Array(sibling),
  yards: Schema.Array(modelYard),
  arrivals: Schema.Array(Vehicle),
  /** Shapes of the arrivals by VIN, null when unknown. */
  bodyTypes: Schema.optionalKey(Schema.Record(Schema.String, Schema.NullOr(BodyTypeName))),
});

export function pickArrivals(rows: readonly (typeof Vehicle.Type)[]) {
  const ranks = new Map<string, number>();

  const ranked = rows
    .map((row) => ({
      row,
      date: YardListing.arrival(row).addedAt,
      photo: Boolean(row.image_url?.trim()),
    }))
    .sort((a, b) => b.date - a.date || a.row.vin.localeCompare(b.row.vin));

  return ranked
    .map((row) => {
      const key = JSON.stringify([row.photo, row.row.source, row.row.location_code]);
      const rank = ranks.get(key) ?? 0;
      ranks.set(key, rank + 1);

      return { ...row, rank };
    })
    .sort(
      (a, b) =>
        Number(b.photo) - Number(a.photo) ||
        a.rank - b.rank ||
        b.date - a.date ||
        a.row.vin.localeCompare(b.row.vin),
    )
    .slice(0, 24)
    .map((entry) => entry.row);
}

function rankedYards(
  rows: readonly (typeof Vehicle.Type)[],
  contexts: ReadonlyMap<string, typeof ModelYardContext.Type>,
  make: string,
  modelSlug: string,
  publications: ReadonlyMap<string, number | null>,
) {
  const totals = new Map<string, { count: number; minYear: number; maxYear: number }>();

  for (const row of rows) {
    const id = row.source + ":" + row.location_code;
    const current = totals.get(id);

    if (current) {
      current.count++;
      current.minYear = Math.min(current.minYear, row.year);
      current.maxYear = Math.max(current.maxYear, row.year);
    } else totals.set(id, { count: 1, minYear: row.year, maxYear: row.year });
  }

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
  rows: readonly (typeof Vehicle.Type)[],
  contexts: ReadonlyMap<string, typeof ModelYardContext.Type>,
  publications: ReadonlyMap<string, number | null>,
): typeof ModelDetail.Type | null {
  if (rows.length !== entry.count) return null;

  let firstYear = Infinity;
  let lastYear = -Infinity;

  for (const row of rows) {
    firstYear = Math.min(firstYear, row.year);
    lastYear = Math.max(lastYear, row.year);
  }

  if (firstYear !== entry.minYear || lastYear !== entry.maxYear) return null;

  return {
    make: { name: make.name, slug: make.slug },
    model: entry,
    siblings: make.models
      .filter((m) => m.slug !== entry.slug)
      .slice(0, 12)
      .map(({ count, name, slug }) => ({ count, name, slug })),
    yards: rankedYards(rows, contexts, make.slug, entry.slug, publications),
    arrivals: pickArrivals(rows),
  };
}
