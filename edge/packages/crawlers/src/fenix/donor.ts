import { FENIX_ORIGIN, FENIX_YARDS, type FenixYardCode } from "./yards.ts";
import { inventoryVin } from "../inventory-vin.ts";
import { normalizeCanonicalMake } from "@junkyard-index/inventory/canonical-make";
import type { FenixRecord } from "./wire.ts";
import { fenixPhotoUrl } from "./photo.ts";

export type FenixDonor = {
  vin: string;
  year: number;
  make: string;
  model: string;
  color: null;
  stockNumber: string | null;
  position: string | null;
  availableDate: string | null;
  photoUrl: string | null;
};

type FenixDonorResult =
  | { status: "available"; donor: FenixDonor }
  | { status: "incomplete"; vin: string | null };

function sourceDate(raw: string, at: number): string | null {
  const match = /^(\d{2})\/(\d{2})\/(\d{2})$/.exec(raw);

  if (!match) return null;
  const year = 2000 + Number(match[3]);
  const month = Number(match[1]) - 1;
  const day = Number(match[2]);
  const date = new Date(Date.UTC(year, month, day));

  return date.getUTCFullYear() === year &&
    date.getUTCMonth() === month &&
    date.getUTCDate() === day &&
    date.getTime() <= at
    ? date.toISOString()
    : null;
}

export const FenixDonor = {
  arrivalDate: sourceDate,
  parse(record: FenixRecord, at: number): FenixDonorResult {
    const vin = inventoryVin(record.vin, record.year);
    const year = /^\d{4}$/.test(record.year) ? Number(record.year) : NaN;
    const make = normalizeCanonicalMake(record.make);
    const model = record.model.trim();

    if (
      !vin ||
      !Number.isInteger(year) ||
      year < 1886 ||
      year > 2100 ||
      !make ||
      /^(?:unknown|other|n\/a)$/i.test(make) ||
      !model ||
      /^(?:unknown|other|n\/a)$/i.test(model) ||
      /\b(?:hold|sold|crush(?:ed)?|removed|inactive)\b|not available/i.test(record.row)
    )
      return { status: "incomplete", vin };

    return {
      status: "available",
      donor: {
        vin,
        year,
        make,
        model,
        color: null,
        stockNumber: /^(?:[1-9]\d{8}|STK\d{6})$/.test(record.stock) ? record.stock : null,
        position:
          /^\d{1,3}$/.test(record.row.trim()) && Number(record.row) > 0 ? record.row.trim() : null,
        availableDate: sourceDate(record.datePlacedInYard, at),
        photoUrl: fenixPhotoUrl(record.photoUrl, record.id),
      },
    };
  },
} as const;

export function transformFenixDonor(donor: FenixDonor, code: FenixYardCode, id: string) {
  const yard = FENIX_YARDS[code];

  return {
    source: yard.source,
    vin: donor.vin,
    year: donor.year,
    make: donor.make,
    model: donor.model,
    color: null,
    stockNumber: donor.stockNumber,
    imageUrl: donor.photoUrl,
    availableDate: donor.availableDate,
    locationCode: code,
    locationName: yard.name,
    locationCity: yard.city,
    state: yard.state === "GA" ? "Georgia" : "New York",
    stateAbbr: yard.state,
    lat: yard.lat,
    lng: yard.lng,
    section: null,
    row: donor.position,
    space: null,
    detailsUrl: FENIX_ORIGIN + "/inventory/" + id,
    partsUrl: null,
    pricesUrl: null,
    engine: null,
    trim: null,
    transmission: null,
  };
}
