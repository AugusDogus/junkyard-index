import { normalizeCanonicalMake } from "@junkyard-index/inventory/canonical-make";
import { Region } from "@junkyard-index/inventory/region";
import { pypYardWebsite } from "@junkyard-index/inventory/yard-website";
import { normalizeCanonicalColor } from "../inventory-color.ts";
import type { PypFilterResponse, PypLocation } from "./native.ts";

const origin = "https://www.pyp.com";

// The legacy ingestion directory also recognizes Canada's three territories.
const territories = [
  { name: "Northwest Territories", abbr: "NT" },
  { name: "Nunavut", abbr: "NU" },
  { name: "Yukon", abbr: "YT" },
];

function normalizeRegion(location: PypLocation) {
  const name = location.State.trim();
  const abbr = location.StateAbbr.trim().toUpperCase();
  const code = abbr || name.toUpperCase();
  const byCode = Region.fromAbbr(code) ?? territories.find((region) => region.abbr === code);
  const lower = name.toLowerCase();

  const byName =
    Region.fromSlug(lower.replaceAll(" ", "-")) ??
    territories.find((region) => region.name.toLowerCase() === lower);

  const region = byCode ?? (!abbr && byName?.name.toLowerCase() === lower ? byName : null);

  if (!region) return { state: name || abbr || "Unknown", stateAbbr: "" };

  // Ingestion title-cases every word, including "Of" and "And".
  return {
    state: region.name.replace(/\b\w/g, (letter) => letter.toUpperCase()),
    stateAbbr: region.abbr,
  };
}

export function pypYard(location: PypLocation) {
  const coordinates =
    Math.abs(location.Lat) <= 90 &&
    Math.abs(location.Lng) <= 180 &&
    (location.Lat !== 0 || location.Lng !== 0);

  return {
    source: "pyp" as const,
    code: location.LocationCode,
    name: /pick your part/i.test(location.Name)
      ? location.Name
      : "LKQ Pick Your Part - " + location.Name,
    operator: "LKQ Pick Your Part",
    address: location.Address,
    city: location.City,
    state: normalizeRegion(location).stateAbbr,
    postalCode: location.Zip,
    lat: coordinates ? location.Lat : null,
    lng: coordinates ? location.Lng : null,
    websiteUrl:
      pypYardWebsite(location.LocationPageURL, location.LocationCode) ??
      pypYardWebsite(location.Urls.Store, location.LocationCode),
    phone: location.Phone,
    email: null,
  };
}

function yardPosition(raw: string): string | null {
  const label = raw.trim();

  if (label.length > 40 || !/^[\p{L}\p{N} ./&#'()-]+$/u.test(label) || !/[\p{L}\p{N}]/u.test(label))
    return null;

  const placeholder = label.toLowerCase().replace(/[^a-z0-9]/g, "");

  return /^(?:na|none|null|undefined|unknown|tbd|tba|pending|unassigned|notassigned|notavailable|notapplicable|unavailable)$/.test(
    placeholder,
  )
    ? null
    : label;
}

export function transformPypVehicle(
  vehicle: PypFilterResponse["ResponseData"]["Vehicles"][number],
  location: PypLocation,
) {
  if (!vehicle.Vin || vehicle.YardCode !== location.LocationCode) return null;

  const year = Number.parseInt(vehicle.Year) || 0;
  const make = normalizeCanonicalMake(vehicle.Make);
  const modelSlug = vehicle.Model.toLowerCase().replaceAll(" ", "-");
  const arrival = Date.parse(vehicle.InYardDate);
  const image = vehicle.Photos.find((photo) => photo.IsPrimary) ?? vehicle.Photos[0];

  return {
    source: "pyp" as const,
    vin: vehicle.Vin,
    year,
    make,
    model: vehicle.Model,
    color: normalizeCanonicalColor(vehicle.Color),
    stockNumber: vehicle.StockNumber || null,
    imageUrl: image?.PhotoPath ?? null,
    availableDate: Number.isFinite(arrival) ? new Date(arrival).toISOString() : null,
    locationCode: vehicle.YardCode,
    locationName: location.Name,
    locationCity: location.City,
    ...normalizeRegion(location),
    lat: location.Lat,
    lng: location.Lng,
    section: yardPosition(vehicle.Section),
    row: yardPosition(vehicle.Row),
    space: yardPosition(vehicle.SpaceNumber),
    detailsUrl:
      origin + location.Urls.Inventory + year + "-" + make.toLowerCase() + "-" + modelSlug + "/",
    partsUrl: location.Urls.Parts
      ? origin + location.Urls.Parts + "?year=" + year + "&make=" + make + "&model=" + vehicle.Model
      : null,
    pricesUrl: location.Urls.Prices ? origin + location.Urls.Prices : null,
    engine: null,
    trim: null,
    transmission: null,
  };
}
