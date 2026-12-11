import { Schema } from "effect";
import { VehicleName } from "./vehicle-name.ts";
import { YardContext, YardContextInput } from "./yard-context.ts";
import { YardPath } from "./yard-path.ts";

const fields = YardContextInput.fields;
const text = Schema.NullOr(Schema.String);
const link = Schema.Struct({ href: Schema.NonEmptyString });

export const MapYard = Schema.Struct({
  source: fields.source,
  code: fields.code,
  name: fields.name,
  city: fields.city,
  state: fields.state,
  lat: fields.lat,
  lng: fields.lng,
  vehicleCount: fields.count,
  address: text,
  phone: text,
  email: text,
  path: Schema.NullOr(link),
  website: Schema.NullOr(
    Schema.Struct({ ...link.fields, kind: Schema.Literals(["provider", "yard"]) }),
  ),
});

export type MapYard = typeof MapYard.Type;

export const LandingYardInput = Schema.Struct({
  source: fields.source,
  code: fields.code,
  name: fields.name,
  city: fields.city,
  state: fields.state,
  lat: fields.lat,
  lng: fields.lng,
  count: fields.count,
  metadata: fields.metadata,
  inventoryUrl: fields.inventoryUrl,
  email: text,
});

const arrivalFields = {
  year: Schema.Int,
  make: Schema.String,
  model: Schema.String,
  source: fields.source,
  locationCode: fields.code,
  city: fields.city,
  state: fields.state,
  imageUrl: text,
};

export const LandingArrivalInput = Schema.Struct({
  ...arrivalFields,
  indexedAt: Schema.Int,
  checkedAt: Schema.NullOr(Schema.Int),
  checkUnknown: Schema.Boolean,
});

export const LandingArrival = Schema.Struct({
  ...arrivalFields,
  indexedAt: Schema.String,
  lastChecked: text,
  yardHref: text,
});

export type LandingArrival = typeof LandingArrival.Type;

const landingLink = Schema.Struct({
  name: Schema.NonEmptyString,
  href: Schema.NonEmptyString,
  yards: Schema.Natural,
});

export const LandingPage = Schema.Struct({
  yards: Schema.Array(MapYard),
  recentVehicles: Schema.Array(LandingArrival),
  regions: Schema.Array(landingLink),
  chains: Schema.Array(landingLink),
});

export function landingYards(inputs: readonly (typeof LandingYardInput.Type)[]): MapYard[] {
  const detailed = inputs.map((input) => ({
    ...YardContext.details({ ...input, publishedAt: null, departedAt: null, check: null }),
    email: input.email,
  }));

  const paths = YardPath.assign(detailed);

  return detailed.map(
    ({ source, code, name, city, state, lat, lng, count, address, phone, email, website }) => {
      const path = paths.get(YardPath.key({ source, code }));

      return {
        source,
        code,
        name,
        city,
        state,
        lat,
        lng,
        vehicleCount: count,
        address,
        phone,
        email,
        path: path ? { href: path.href } : null,
        website,
      };
    },
  );
}

function checkedLabel(row: typeof LandingArrivalInput.Type, now: number) {
  if (row.checkUnknown) return "Last check unknown";

  if (row.checkedAt === null || now - row.checkedAt <= 36 * 3_600_000) return null;
  const days = Math.floor((now - row.checkedAt) / 86_400_000);

  return `Last checked ${days} ${days === 1 ? "day" : "days"} ago`;
}

/** Production showcases one photographed model per yard before repeating either. */
export function landingArrivals(
  rows: readonly (typeof LandingArrivalInput.Type)[],
  yards: readonly MapYard[],
  now: number,
): LandingArrival[] {
  const paths = new Map(yards.map((yard) => [YardPath.key(yard), yard.path?.href ?? null]));
  const seen = new Set<string>();
  const perYard = new Map<string, number>();
  const ranked = [...rows.filter((row) => row.imageUrl), ...rows.filter((row) => !row.imageUrl)];

  return ranked
    .map((row, index) => {
      const make = VehicleName.makeKey(row.make) ?? row.make.trim().toUpperCase();
      const model = VehicleName.modelKey(row.make, row.model) ?? row.model.trim().toUpperCase();
      const key = JSON.stringify([make, model]);
      const repeat = seen.has(key);
      seen.add(key);
      const yard = YardPath.key({ source: row.source, code: row.locationCode });
      const yardRank = perYard.get(yard) ?? 0;

      if (!repeat) perYard.set(yard, yardRank + 1);

      return { row, index, repeat, photo: Boolean(row.imageUrl), yardRank, yard };
    })
    .sort(
      (a, b) =>
        Number(a.repeat) - Number(b.repeat) ||
        Number(b.photo) - Number(a.photo) ||
        a.yardRank - b.yardRank ||
        a.index - b.index,
    )
    .slice(0, 12)
    .map(({ row, yard }) => {
      const { year, make, model, source, locationCode, city, state, imageUrl, indexedAt } = row;

      return {
        year,
        make,
        model,
        source,
        locationCode,
        city,
        state,
        imageUrl,
        indexedAt: new Date(indexedAt).toISOString(),
        lastChecked: checkedLabel(row, now),
        yardHref: paths.get(yard) ?? null,
      };
    });
}
