import { normalizeCanonicalMake } from "@junkyard-index/inventory/canonical-make";
import { Region } from "@junkyard-index/inventory/region";
import { normalizeCanonicalColor } from "../inventory-color.ts";
import type { WrenchApartLocation, WrenchApartVehicle } from "./documents.ts";

export function wrenchApartYard(location: WrenchApartLocation) {
  const name = location.name?.trim();
  const city = location.city?.trim();
  const state = location.state?.trim();
  const { geoLat: lat, geoLng: lng } = location;

  const region =
    state && (Region.fromAbbr(state) ?? Region.fromSlug(state.toLowerCase().replaceAll(" ", "-")));

  if (
    !name ||
    !city ||
    !region ||
    lat == null ||
    lng == null ||
    Math.abs(lat) > 90 ||
    Math.abs(lng) > 180 ||
    (lat === 0 && lng === 0)
  )
    return null;

  return {
    yard: {
      source: "wrenchapart" as const,
      code: String(location.id),
      name: `Wrench-A-Part - ${name}`,
      operator: "Wrench-A-Part",
      address: location.street?.trim() || null,
      city,
      state: region.abbr,
      postalCode: location.zip?.trim() || null,
      lat,
      lng,
      websiteUrl: null,
      phone: location.phone?.trim() || null,
      email: null,
    },
    region,
    pricesUrl: priceList(location.slug),
  };
}

function priceList(value: string | null | undefined) {
  const slug = value?.trim();

  return slug && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)
    ? `https://wrenchapart.com/${slug}-price-list.html`
    : null;
}

function imageLink(value: string | null | undefined) {
  const image = value ? URL.parse(value) : null;

  return image && ["http:", "https:"].includes(image.protocol) && !image.username && !image.password
    ? image.href
    : null;
}

export function wrenchApartVehicle(
  record: WrenchApartVehicle,
  location: NonNullable<ReturnType<typeof wrenchApartYard>>,
) {
  const { yard, region, pricesUrl } = location;
  const vin = record.vin?.trim().toUpperCase();
  const year = record.modelYear;
  const make = record.make?.name.trim();
  const model = record.model?.name.trim();

  // Wrench-A-Part publishes some short IDs even for modern model years.
  if (!vin || year == null || !Number.isInteger(year) || year <= 0 || !make || !model) return null;
  const arrived = record.dateAdded ? new Date(record.dateAdded) : null;
  const row = record.row?.id;

  return {
    source: yard.source,
    vin,
    year,
    make: normalizeCanonicalMake(make),
    model,
    color: normalizeCanonicalColor(record.color ?? null),
    stockNumber: record.stockNumber?.trim() || null,
    imageUrl: imageLink(record.photo),
    availableDate: arrived && Number.isFinite(arrived.getTime()) ? arrived.toISOString() : null,
    locationCode: yard.code,
    locationName: yard.name,
    locationCity: yard.city,
    state: region.name,
    stateAbbr: region.abbr,
    lat: yard.lat,
    lng: yard.lng,
    section: null,
    row: row == null ? null : String(row),
    space: null,
    detailsUrl: `https://wrenchapart.com/vehicle-info/${encodeURIComponent(vin)}`,
    partsUrl: null,
    pricesUrl,
    engine: null,
    trim: null,
    transmission: null,
  };
}
