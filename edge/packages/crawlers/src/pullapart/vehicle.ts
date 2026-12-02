import { normalizeCanonicalMake } from "@junkyard-index/inventory/canonical-make";
import { Region } from "@junkyard-index/inventory/region";
import { YardName } from "@junkyard-index/inventory/yard-name";
import { Schema } from "effect";
import { normalizeCanonicalColor } from "../inventory-color.ts";
import { PullapartEnrichment } from "./cache.ts";
import {
  PullapartGeo,
  type PullapartLocation,
  type PullapartRow,
  type PullapartDetail,
} from "./wire.ts";

const text = Schema.String;
const optional = Schema.NullOr(text);

export const PullapartCanonicalVehicle = Schema.Struct({
  source: Schema.Literal("pullapart"),
  vin: Schema.NonEmptyString,
  year: Schema.Int,
  make: Schema.NonEmptyString,
  model: Schema.NonEmptyString,
  stockNumber: Schema.NonEmptyString,
  availableDate: optional,
  locationCode: Schema.NonEmptyString,
  locationName: text,
  locationCity: text,
  state: text,
  stateAbbr: text,
  ...PullapartGeo.fields,
  section: Schema.Null,
  row: optional,
  space: Schema.Null,
  detailsUrl: text,
  partsUrl: Schema.Null,
  pricesUrl: Schema.Null,
  ...PullapartEnrichment.fields,
});

export type PullapartCanonicalVehicle = typeof PullapartCanonicalVehicle.Type;

const operator = (location: PullapartLocation) =>
  location.siteTypeID === 5 ? "U-Pull-&-Pay" : "Pull-A-Part";

const territories = new Map([
  ["northwest territories", "NT"],
  ["nunavut", "NU"],
  ["yukon", "YT"],
]);

function region(raw: string) {
  const name = raw.trim();
  const normalized = name.toLowerCase();
  const byName = Region.fromSlug(normalized.replace(/ /g, "-"));

  const known =
    Region.fromAbbr(name) ?? (byName?.name.toLowerCase() === normalized ? byName : null);

  const territory = [...territories].find(
    ([title, abbr]) => title === normalized || abbr === name.toUpperCase(),
  );

  const label = known?.name ?? territory?.[0];

  return {
    state: label ? label.toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase()) : name || "Unknown",
    stateAbbr: known?.abbr ?? territory?.[1] ?? "",
  };
}

function yardName(location: PullapartLocation, name: string, city: string) {
  return YardName.resolve({ source: "pullapart", name, city, operator: operator(location) });
}

export function pullapartYard(location: PullapartLocation) {
  return {
    source: "pullapart" as const,
    code: String(location.locationID),
    name: yardName(location, location.locationName, location.cityName),
    operator: operator(location),
    address: [location.address1, location.address2].filter(Boolean).join(", "),
    city: location.cityName,
    state: region(location.stateName).stateAbbr,
    postalCode: location.zipCode,
    websiteUrl: null,
    phone: location.phone,
    email: null,
    lat: null,
    lng: null,
  };
}

const record = Schema.is(Schema.JsonObject);
const isText = Schema.is(Schema.String);

function inline(info: Schema.Json, keys: readonly string[]) {
  if (!record(info)) return null;

  for (const key of keys) {
    const value = info[key];

    if (isText(value) && value.trim()) return value.trim();
  }

  return null;
}

const trimmed = (v: string | null | undefined) => v?.trim() || null;

function numeric(value: number | string | null | undefined) {
  if (value == null || (isText(value) && !value.trim())) return null;
  const number = Number(value);

  return Number.isFinite(number) ? number : null;
}

function engine(detail: PullapartDetail | null) {
  const size = numeric(detail?.engineSize);
  const block = trimmed(detail?.engineBlock);
  const cylinders = numeric(detail?.engineCylinders);
  const aspiration = trimmed(detail?.engineAspiration);
  const family = (block ?? "") + (cylinders === null ? "" : Math.trunc(cylinders));

  return (
    [size !== null ? size + "L" : null, family, aspiration !== "N/A" ? aspiration : null]
      .filter(Boolean)
      .join(" ") || null
  );
}

const transmissionTypes = new Map([
  ["A", "Automatic"],
  ["M", "Manual"],
]);

function transmission(detail: PullapartDetail | null) {
  const type = trimmed(detail?.transType);

  if (!type) return null;
  const speeds = numeric(detail?.transSpeeds);

  return (
    (speeds !== null ? Math.trunc(speeds) + "-Speed " : "") + (transmissionTypes.get(type) ?? type)
  );
}

function availableDate(raw: string | null) {
  const value = trimmed(raw);

  if (!value) return null;
  const [day] = /^\d{4}-\d{2}-\d{2}/.exec(value) ?? [];
  const date = new Date(day ? day + "T00:00:00.000Z" : value);

  if (!Number.isFinite(date.getTime())) return null;
  const iso = date.toISOString();

  return day && day !== iso.slice(0, 10) ? null : iso;
}

type Enrichment =
  | { cached: PullapartEnrichment }
  | { detail: PullapartDetail | null; imageUrl: string | null };

export function pullapartVehicle(
  row: PullapartRow,
  location: PullapartLocation,
  geo: PullapartGeo,
  enrichment: Enrichment,
): PullapartCanonicalVehicle | null {
  if (
    location.locationID !== row.locID ||
    !row.vin.trim() ||
    !row.makeName.trim() ||
    !row.modelName.trim()
  )
    return null;
  const city = location.cityName.trim() || "Unknown";
  const cached = "cached" in enrichment ? enrichment.cached : null;
  const detail = "detail" in enrichment ? enrichment.detail : null;
  const host = location.siteTypeID === 5 ? "www.upullandpay.com" : "www.pullapart.com";

  const query = new URLSearchParams({
    LocationID: String(row.locID),
    LocationPage: "True",
    Locations: String(row.locID),
    MakeID: String(row.makeID),
    Models: String(row.modelID),
    Years: String(row.modelYear),
  });

  return {
    source: "pullapart",
    vin: row.vin.trim(),
    year: row.modelYear,
    make: normalizeCanonicalMake(row.makeName),
    model: row.modelName.trim(),
    stockNumber: String(row.ticketID),
    availableDate: availableDate(row.dateYardOn),
    locationCode: String(location.locationID),
    locationName: yardName(location, location.locationName.trim() || row.locName.trim(), city),
    locationCity: city,
    ...region(location.stateName),
    ...geo,
    section: null,
    row: String(row.row).trim() || null,
    space: null,
    detailsUrl: "https://" + host + "/inventory/search/?" + query.toString() + "#results",
    partsUrl: null,
    pricesUrl: null,
    color:
      cached?.color ??
      normalizeCanonicalColor(
        trimmed(detail?.color) ?? inline(row.extendedInfo, ["color", "exteriorColor"]),
      ),
    imageUrl: "cached" in enrichment ? enrichment.cached.imageUrl : enrichment.imageUrl,
    engine:
      cached?.engine ?? engine(detail) ?? inline(row.extendedInfo, ["engine", "engineDescription"]),
    trim: cached?.trim ?? trimmed(detail?.trim) ?? inline(row.extendedInfo, ["trim"]),
    transmission:
      cached?.transmission ??
      transmission(detail) ??
      inline(row.extendedInfo, ["transmission", "transmissionDescription"]),
  };
}
