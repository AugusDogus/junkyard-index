import type { Location } from "~/lib/types";
import {
  normalizeCanonicalColor,
  normalizeCanonicalMake,
} from "./normalization";
import type { PypVehicleCard } from "./pyp-api";
import type { CanonicalVehicle } from "./types";

const PYP_BASE = "https://www.pyp.com";

/** Positions are short provider labels, not descriptions, markup, or URLs. */
function yardPosition(value: string): string | null {
  const label = value.trim();
  if (
    label.length > 40 ||
    !/^[\p{L}\p{N} ./&#'()-]+$/u.test(label) ||
    !/[\p{L}\p{N}]/u.test(label)
  ) {
    return null;
  }
  const placeholder = label.toLowerCase().replace(/[^a-z0-9]/g, "");
  return /^(?:na|none|null|undefined|unknown|tbd|tba|pending|unassigned|notassigned|notavailable|notapplicable|unavailable)$/.test(
    placeholder,
  )
    ? null
    : label;
}

function parseAvailableDate(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // PYP renders arrival dates as MM/DD/YYYY (e.g. "12/21/2026"). Parse in UTC
  // so host timezones never shift the date by a day.
  const usDate = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(trimmed);
  if (usDate?.[1] && usDate[2] && usDate[3]) {
    const month = Number(usDate[1]);
    const day = Number(usDate[2]);
    const year = Number(usDate[3]);
    const utc = new Date(Date.UTC(year, month - 1, day));
    if (
      utc.getUTCFullYear() === year &&
      utc.getUTCMonth() === month - 1 &&
      utc.getUTCDate() === day
    ) {
      return utc.toISOString();
    }
    return null;
  }

  const parsed = new Date(trimmed);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function normalizeImageUrl(images: readonly string[]): string | null {
  for (const candidate of images) {
    const trimmed = candidate.trim();
    if (!trimmed) continue;
    const parsed = URL.parse(trimmed);
    if (
      parsed &&
      (parsed.protocol === "https:" || parsed.protocol === "http:")
    ) {
      return parsed.href;
    }
  }
  return null;
}

function normalizeDetailsUrl(
  rawUrl: string,
  location: Location,
  year: number,
  make: string,
  model: string,
  vin: string,
): string {
  const parsed = rawUrl ? URL.parse(rawUrl, PYP_BASE) : null;
  if (
    parsed &&
    parsed.protocol === "https:" &&
    (parsed.hostname === "www.pyp.com" || parsed.hostname === "pyp.com") &&
    parsed.pathname.startsWith("/yard-inventory/")
  ) {
    parsed.hash = "";
    return parsed.href;
  }
  const modelSlug = model.toLowerCase().trim().replace(/\s+/g, "-");
  const makeSlug = make.toLowerCase().trim().replace(/\s+/g, "-");
  const inventoryPath = location.urls?.inventory || "/yard-inventory";
  const basePath = inventoryPath.replace(/\/+$/, "");
  return `${PYP_BASE}${basePath}/${year}-${makeSlug}-${modelSlug}/${encodeURIComponent(vin)}`;
}

function normalizePartsUrl(
  partsHref: string | null,
  location: Location,
  year: number,
  make: string,
  model: string,
): string | null {
  if (partsHref) {
    const parsed = URL.parse(partsHref, PYP_BASE);
    if (
      parsed &&
      parsed.protocol === "https:" &&
      (parsed.hostname === "www.pyp.com" || parsed.hostname === "pyp.com") &&
      parsed.pathname.startsWith("/yard-inventory/find-parts/")
    ) {
      return parsed.href;
    }
  }
  if (!location.urls?.parts) return null;
  const query = new URLSearchParams({
    year: String(year),
    make,
    model,
  });
  return `${PYP_BASE}${location.urls.parts}?${query}`;
}

/**
 * Transform a PYP vehicle card to our canonical format.
 * Pure function with no side effects or network calls.
 */
export function transformPypVehicle(
  v: PypVehicleCard,
  locationMap: ReadonlyMap<string, Location>,
): CanonicalVehicle | null {
  const vin = v.vin.trim();
  if (!vin) return null;

  const location = locationMap.get(v.yardCode);
  if (!location) return null;

  const year = Number.parseInt(v.year, 10) || 0;
  const make = normalizeCanonicalMake(v.make);
  const model = v.model.trim();
  const color = normalizeCanonicalColor(v.color);
  const imageUrl = normalizeImageUrl(v.images);
  const availableDate = parseAvailableDate(v.availableDate);
  const detailsUrl = normalizeDetailsUrl(
    v.url,
    location,
    year,
    make,
    model,
    vin,
  );
  const partsUrl = normalizePartsUrl(v.partsHref, location, year, make, model);
  const pricesUrl = location.urls?.prices
    ? `${PYP_BASE}${location.urls.prices}`
    : null;

  return {
    vin,
    source: "pyp",
    year,
    make,
    model,
    color,
    stockNumber: v.stockNumber.trim() || null,
    imageUrl,
    availableDate,
    locationCode: v.yardCode,
    locationName: location.name,
    locationCity: location.city,
    state: location.state,
    stateAbbr: location.stateAbbr,
    lat: location.lat,
    lng: location.lng,
    section: yardPosition(v.section),
    row: yardPosition(v.row),
    space: yardPosition(v.space),
    detailsUrl,
    partsUrl,
    pricesUrl,
    engine: null,
    trim: null,
    transmission: null,
  };
}
