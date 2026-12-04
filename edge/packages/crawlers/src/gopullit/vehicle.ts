import { normalizeCanonicalMake } from "@junkyard-index/inventory/canonical-make";
import type { GopullitInventoryRecord } from "./wire.ts";
import { GOPULLIT_ORIGIN, GOPULLIT_LOCATIONS, type GopullitLocation } from "./yards.ts";

function photo(raw: string | null | undefined) {
  const url = raw ? URL.parse(raw) : null;

  return url &&
    url.protocol === "https:" &&
    ["gopullit.com", "www.gopullit.com"].includes(url.host) &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    !/(?:placeholder|no[-_ ]?(?:image|photo)|coming[-_ ]?soon|logo)/i.test(url.pathname) &&
    /\.(?:jpe?g|png|webp)$/i.test(url.pathname)
    ? url.href
    : null;
}

export interface CompleteGopullitInventoryRecord extends GopullitInventoryRecord {
  make: string;
  model: string;
  vin: string;
  yardCity: string;
  yardDate: string;
  yardState: string;
  year: string;
}

function hasText(value: string | null | undefined): value is string {
  return Boolean(value?.trim());
}

export function hasGopullitVehicleMetadata(
  record: GopullitInventoryRecord,
): record is CompleteGopullitInventoryRecord {
  return (
    hasText(record.make) &&
    hasText(record.model) &&
    hasText(record.vin) &&
    hasText(record.yardCity) &&
    hasText(record.yardDate) &&
    hasText(record.yardState) &&
    hasText(record.year)
  );
}

export function resolveGopullitLocation(
  record: CompleteGopullitInventoryRecord,
): GopullitLocation | null {
  const city = record.yardCity.trim().toUpperCase();
  const stateAbbr = record.yardState.trim().toUpperCase();

  return (
    GOPULLIT_LOCATIONS.find(
      (location) => location.city.toUpperCase() === city && location.stateAbbr === stateAbbr,
    ) ?? null
  );
}

function parseAvailableDate(value: string): string | null {
  const match = /^(\d{2})\/(\d{2})\/(\d{2})$/.exec(value.trim());

  if (!match) return null;
  const month = Number.parseInt(match[1] ?? "", 10);
  const day = Number.parseInt(match[2] ?? "", 10);
  const year = 2000 + Number.parseInt(match[3] ?? "", 10);
  const date = new Date(Date.UTC(year, month - 1, day));

  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }

  return date.toISOString();
}

function optionalValue(value: string | null | undefined): string | null {
  const normalized = value?.trim() ?? "";

  return normalized.length > 0 ? normalized : null;
}

export function transformGopullitVehicle(
  record: CompleteGopullitInventoryRecord,
  location: GopullitLocation,
) {
  const vin = record.vin.trim().toUpperCase();
  const year = Number.parseInt(record.year, 10);
  const model = record.model.trim();

  if (!vin || !model || !Number.isInteger(year) || year <= 0) return null;

  const imageUrl =
    (record.gallery ?? [])
      .flatMap((image) => [image.full, image.thumbnail])
      .map(photo)
      .find((value) => value !== null) ?? null;

  const stockNumber = record.title.trim();

  const detailsUrl = new URL(
    `/inventory/${stockNumber.toLowerCase()}/`,
    GOPULLIT_ORIGIN,
  ).toString();

  return {
    vin,
    source: "gopullit" as const,
    year,
    make: normalizeCanonicalMake(record.make),
    model,
    color: null,
    stockNumber: optionalValue(stockNumber),
    imageUrl,
    availableDate: parseAvailableDate(record.yardDate),
    locationCode: location.code,
    locationName: location.locationName,
    locationCity: location.city,
    state: location.state,
    stateAbbr: location.stateAbbr,
    lat: location.lat,
    lng: location.lng,
    section: null,
    row: optionalValue(record.location),
    space: null,
    detailsUrl,
    partsUrl: `${GOPULLIT_ORIGIN}/parts-price-list/`,
    pricesUrl: `${GOPULLIT_ORIGIN}/parts-price-list/`,
    engine: null,
    trim: null,
    transmission: null,
  };
}
