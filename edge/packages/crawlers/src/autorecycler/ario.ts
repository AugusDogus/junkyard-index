import { Schema } from "effect";
import { Region } from "@junkyard-index/inventory/region";
import { normalizeCanonicalMake } from "@junkyard-index/inventory/canonical-make";
import { normalizeCanonicalColor } from "../inventory-color.ts";
import { inventoryVin } from "../inventory-vin.ts";
import { hollanderVin } from "../hollanderstores/vin.ts";
import { arioLocationCode, requiresArioCheckDigit, type ArioCustomerYard } from "./yards.ts";

const text = Schema.optionalKey(Schema.NullOr(Schema.String));

const item = Schema.Struct({
  id: Schema.NonEmptyString,
  yard: Schema.String,
  yard_id: Schema.String.check(Schema.isUUID()),
  item_rank: Schema.Int.check(Schema.isGreaterThan(0)),
  total_yard_inventory: Schema.Natural,
  vin: text,
  year: Schema.optionalKey(Schema.NullOr(Schema.Union([Schema.String, Schema.Number]))),
  make: text,
  model: text,
  ario_make: text,
  ario_model: text,
  color: text,
  stock: text,
  row: text,
  image_url: text,
  date_placed: text,
  ario_date_placed: text,
  ario_date_removed: text,
});

const latitude = Schema.Number.check(Schema.isBetween({ minimum: -90, maximum: 90 }));
const longitude = Schema.Number.check(Schema.isBetween({ minimum: -180, maximum: 180 }));

const directory = Schema.Array(
  Schema.Struct({
    id: Schema.String.check(Schema.isUUID()),
    slug: Schema.NullOr(Schema.String),
    display_name: Schema.NullOr(Schema.String),
    organization_id: Schema.NullOr(Schema.String.check(Schema.isUUID())),
    address: text,
    data: Schema.Struct({
      source: Schema.optionalKey(Schema.String),
      crush_client_id: Schema.optionalKey(Schema.String),
      latitude: Schema.optionalKey(latitude),
      longitude: Schema.optionalKey(longitude),
      mapCenter: Schema.optionalKey(Schema.Tuple([longitude, latitude])),
    }),
  }),
);

const group = Schema.Struct({
  error: Schema.optionalKey(Schema.Never),
  items: Schema.Array(item).check(Schema.isMaxLength(3400)),
  total: Schema.Natural,
  yards_meta: Schema.Array(
    Schema.Struct({
      yard: Schema.String,
      returned: Schema.Natural,
      total_matching: Schema.Natural.check(Schema.isLessThanOrEqualTo(100000)),
      truncated: Schema.Boolean,
      next_offset: Schema.Natural,
    }),
  ).check(Schema.isMaxLength(34)),
});

export const decodeArioDirectory = Schema.decodeUnknownSync(directory);
export const decodeArioGroup = Schema.decodeUnknownSync(group);

export type ArioGroup = typeof group.Type;

export type ArioItem = typeof item.Type;

export function arioOwner(config: ArioCustomerYard, entries: typeof directory.Type) {
  const matches = entries.filter((entry) => entry.slug === config.slug);
  const yard = matches[0];

  if (
    matches.length !== 1 ||
    !yard ||
    !yard.display_name?.trim() ||
    yard.id !== config.id ||
    yard.organization_id !== config.organizationId
  )
    throw new Error("Changed Ario yard ownership: " + config.slug);

  if (
    "nativeFeed" in config &&
    (yard.data.source !== config.nativeFeed.source ||
      yard.data.crush_client_id !== config.nativeFeed.clientId)
  )
    throw new Error("Changed Ario feed authority: " + config.slug);

  const override = "locationOverride" in config ? config.locationOverride : null;
  const lat = override?.lat ?? yard.data.latitude ?? yard.data.mapCenter?.[1];
  const lng = override?.lng ?? yard.data.longitude ?? yard.data.mapCenter?.[0];
  const region = Region.fromAbbr(config.state);

  if (lat === undefined || lng === undefined || (lat === 0 && lng === 0) || !region)
    throw new Error("Missing physical Ario yard coordinates: " + config.slug);

  return {
    locationCode: arioLocationCode(config),
    locationName: yard.display_name.trim(),
    locationCity: config.city,
    state: region.name,
    stateAbbr: config.state,
    lat,
    lng,
  };
}

export type AutoRecyclerGeo = ReturnType<typeof arioOwner>;

export function arioDate(entry: ArioItem) {
  const value = entry.ario_date_placed || entry.date_placed;

  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(value + "T00:00:00Z");

  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
    ? date.toISOString()
    : null;
}

function photo(raw: ArioItem["image_url"]) {
  for (const part of raw?.split(",") ?? []) {
    const value = part.trim();
    const url = URL.parse(value.startsWith("//") ? "https:" + value : value);
    const name = url?.pathname.split("/").at(-1);

    if (
      url?.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      name &&
      !/(?:placeholder|no[-_ ]?(?:image|photo)|coming[-_ ]?soon|logo)/i.test(url.pathname) &&
      (!name.includes(".") || /\.(?:jpe?g|png|webp)$/i.test(name))
    )
      return url.href;
  }

  return null;
}

export function arioVehicle(config: ArioCustomerYard, geo: AutoRecyclerGeo, entry: ArioItem) {
  const vin = inventoryVin(entry.vin ?? "", String(entry.year ?? ""));
  const year = Number(entry.year);
  const make = normalizeCanonicalMake(entry.ario_make || entry.make || "");
  const model = (entry.ario_model || entry.model || "").trim();

  if (
    !vin ||
    (requiresArioCheckDigit(config) && vin.length === 17 && !hollanderVin(vin)) ||
    !Number.isInteger(year) ||
    year < 1886 ||
    year > 2100 ||
    !make ||
    !model
  )
    return null;

  return {
    vin,
    source: "autorecycler" as const,
    year,
    make,
    model,
    ...geo,
    color: normalizeCanonicalColor(entry.color ?? ""),
    stockNumber: entry.stock || null,
    imageUrl: photo(entry.image_url),
    availableDate: arioDate(entry),
    section: null,
    row: entry.row || null,
    space: null,
    engine: null,
    trim: null,
    transmission: null,
    partsUrl: null,
    pricesUrl: null,
    detailsUrl:
      "https://ario.autorecycler.io/search?yard=" +
      encodeURIComponent(entry.yard) +
      "&inv=" +
      encodeURIComponent(entry.id),
  };
}
