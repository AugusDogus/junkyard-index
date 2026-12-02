import { normalizeCanonicalMake } from "@junkyard-index/inventory/canonical-make";
import { Region } from "@junkyard-index/inventory/region";
import { website } from "@junkyard-index/inventory/yard-website";
import { normalizeCanonicalColor } from "./inventory-color.ts";
import type { Row52Location, Row52Vehicle } from "./row52-native.ts";

const territories = new Map([
  ["NT", "Northwest Territories"],
  ["NU", "Nunavut"],
  ["YT", "Yukon"],
]);

function region(location: Row52Location) {
  const raw = location.state.trim();
  const abbreviation = (location.stateAbbreviation ?? location.state).trim().toUpperCase();
  const known = Region.fromAbbr(abbreviation)?.name ?? territories.get(abbreviation);

  if (known) return { state: known, stateAbbr: abbreviation };

  if (abbreviation) return { state: raw || abbreviation, stateAbbr: "" };

  // An explicitly empty abbreviation uses the legacy region-name inference.
  const name = Region.fromAbbr(raw) ?? Region.fromSlug(raw.toLowerCase().replaceAll(" ", "-"));

  if (name) return { state: name.name, stateAbbr: name.abbr };

  for (const [abbr, territory] of territories)
    if (raw.toUpperCase() === abbr || raw.toLowerCase() === territory.toLowerCase())
      return { state: territory, stateAbbr: abbr };

  return { state: raw || "Unknown", stateAbbr: "" };
}

function yard(location: Row52Location) {
  const { latitude: lat, longitude: lng } = location;
  const known = Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && (lat !== 0 || lng !== 0);

  return {
    source: "row52" as const,
    code: String(location.locationId),
    name: location.name,
    operator: null,
    address: [location.address1, location.address2].filter(Boolean).join(", "),
    city: location.city,
    state: region(location).stateAbbr,
    postalCode: location.zipCode,
    lat: known ? lat : null,
    lng: known ? lng : null,
    websiteUrl: website(location.webUrl),
    phone: location.phone || null,
    email: null,
  };
}

export function row52Catalog(
  rows: readonly Row52Location[],
  excludedLocationIds: readonly number[],
) {
  const excluded = new Set(excludedLocationIds);
  const sorted = [...rows].sort((a, b) => a.locationId - b.locationId);

  const locations = new Map(
    sorted
      .filter((r) => r.isParticipating && r.isPublishable && !excluded.has(r.locationId))
      .map((r) => [r.locationId, r]),
  );

  const yards = [...locations.values()].map(yard);
  const counts = new Map<string, number>();

  for (const { websiteUrl } of yards)
    if (websiteUrl) counts.set(websiteUrl, (counts.get(websiteUrl) ?? 0) + 1);

  return {
    locations,
    yards: yards.map((y) => ({
      ...y,
      websiteUrl: y.websiteUrl && counts.get(y.websiteUrl) === 1 ? y.websiteUrl : null,
    })),
  };
}

export function row52Vehicle(vehicle: Row52Vehicle, directory: ReadonlyMap<number, Row52Location>) {
  const location = directory.get(vehicle.locationId);
  const rawMake = vehicle.model?.make?.name;
  const model = vehicle.model?.name;

  if (!location || !vehicle.vin || !rawMake || !model) return null;
  const photo = vehicle.images?.find((i) => i.isActive && i.isVisible && i.size1);
  const parts = location.partsPricingUrl || "";

  return {
    vin: vehicle.vin,
    source: "row52" as const,
    year: vehicle.year,
    make: normalizeCanonicalMake(rawMake),
    model,
    color: normalizeCanonicalColor(vehicle.color),
    stockNumber: vehicle.barCodeNumber || null,
    imageUrl: photo
      ? (photo.resourceUrl || "https://cdn.row52.com/images/") +
        photo.size1 +
        (photo.extension || ".JPG")
      : null,
    availableDate: vehicle.dateAdded || null,
    locationCode: String(location.locationId),
    locationName: location.name,
    locationCity: location.city,
    ...region(location),
    lat: location.latitude,
    lng: location.longitude,
    section: null,
    row: vehicle.row || null,
    space: vehicle.slot || null,
    detailsUrl: "https://row52.com/Vehicle/Index/" + vehicle.vin,
    partsUrl: parts,
    pricesUrl: parts,
    engine: vehicle.engine,
    trim: vehicle.trim,
    transmission: vehicle.transmission,
  };
}
