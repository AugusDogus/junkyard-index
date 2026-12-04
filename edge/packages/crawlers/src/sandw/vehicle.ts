import { normalizeCanonicalMake } from "@junkyard-index/inventory/canonical-make";
import { inventoryVin } from "../inventory-vin.ts";
import type { SandwRecord } from "./report.ts";
import { SANDW_CATALOG, SANDW_ORIGIN, SANDW_YARD } from "./yard.ts";

export const optionalText = (raw: string | null | undefined): string | null =>
  raw != null &&
  raw.trim().length > 0 &&
  raw.length <= 200 &&
  ![...raw].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127) &&
  !/^(?:unknown|other|n\/?a|null|none|not available|-)$/i.test(raw.trim())
    ? raw.trim()
    : null;

const date = (raw: string | null | undefined): string | null => {
  if (raw == null || !/^\d{4}-\d{2}-\d{2}T00:00:00\.000Z$/.test(raw)) return null;
  const value = new Date(raw);

  return Number.isFinite(value.getTime()) && value.toISOString() === raw ? raw.slice(0, 10) : null;
};

const image = (raw: string | null | undefined, stock: string | null) => {
  if (raw == null || stock === null) return null;
  const url = URL.parse(raw);

  // No native photos were published in the qualification report. Future
  // photos require an owned, stock-bound path rather than a guessed CDN.
  return url &&
    url.origin === SANDW_ORIGIN &&
    !url.search &&
    !url.hash &&
    !url.username &&
    !url.password &&
    url.pathname.split("/").includes(stock) &&
    /\.(?:jpe?g|png|webp)$/i.test(url.pathname)
    ? url.href
    : null;
};

export function transformSandwRecord(record: SandwRecord) {
  const rawYear = String(record.year ?? "");
  const year = /^\d{4}$/.test(rawYear) ? Number(rawYear) : 0;
  const vin = inventoryVin(record.vin ?? "", rawYear);

  const make = optionalText(record.make),
    model = optionalText(record.model);

  if (
    !vin ||
    year < 1886 ||
    year > 2100 ||
    !make ||
    !model ||
    (record.vinLast6 !== null &&
      record.vinLast6 !== undefined &&
      record.vinLast6 !== "" &&
      record.vinLast6 !== vin.slice(-6))
  )
    return { status: "rejected" as const, observedVins: vin ? [vin] : [] };
  const stock = optionalText(record.stockNumber);
  const location = optionalText(record.location);

  return {
    status: "available" as const,
    vehicle: {
      source: SANDW_YARD.source,
      vin,
      year,
      make: normalizeCanonicalMake(make),
      model,
      color: optionalText(record.color),
      stockNumber: stock,
      imageUrl: image(record.imageUrl, stock),
      availableDate: date(record.arrivalDate),
      locationCode: SANDW_YARD.code,
      locationName: SANDW_YARD.name,
      locationCity: SANDW_YARD.city,
      state: "Georgia",
      stateAbbr: "GA",
      lat: SANDW_YARD.lat,
      lng: SANDW_YARD.lng,
      row: location?.match(/^Row (\d+)$/)?.[1] ?? null,
      section: null,
      space: null,
      // The native UI has no donor detail/deep-filter URL. Use its actual
      // searchable VIN/stock catalog, without inventing a query or fragment.
      detailsUrl: SANDW_CATALOG,
      partsUrl: null,
      pricesUrl: null,
      engine: null,
      trim: null,
      transmission: null,
    },
  };
}

export type SandwVehicle = Extract<
  ReturnType<typeof transformSandwRecord>,
  { status: "available" }
>["vehicle"];
