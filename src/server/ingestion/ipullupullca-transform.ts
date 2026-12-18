import type { CanonicalVehicle } from "./types";
import { inventoryVin } from "./inventory-vin";
import { normalizeCanonicalMake, normalizeRegion } from "./normalization";
import type { IPullUPullCaRecord } from "./ipullupullca-client";
import {
  IPULLUPULLCA_INVENTORY_URL,
  type IPullUPullCaYard,
} from "./ipullupullca-yard-metadata";

export type IPullUPullCaCanonicalVehicle = CanonicalVehicle & {
  source: "ipullupullca";
};

export function ipullUPullCaVin(record: IPullUPullCaRecord): string | null {
  return inventoryVin(record.VIN, record.Year);
}

export function isUsableIPullUPullCaRecord(
  record: IPullUPullCaRecord,
): boolean {
  const yearText = record.Year.trim();
  const year = Number(yearText);
  return (
    ipullUPullCaVin(record) !== null &&
    /^\d{4}$/.test(yearText) &&
    year >= 1886 &&
    year <= new Date().getUTCFullYear() + 1 &&
    record.Make.trim().length > 0 &&
    record.Model.trim().length > 0
  );
}

function availableDate(value: string): string | null {
  const day = /^(\d{4}-\d{2}-\d{2})$/.exec(value.trim())?.[1];
  if (!day) return null;
  const date = new Date(`${day}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) &&
    date.toISOString().slice(0, 10) === day
    ? date.toISOString()
    : null;
}

export function transformIPullUPullCaVehicle(
  record: IPullUPullCaRecord,
  yard: IPullUPullCaYard,
): IPullUPullCaCanonicalVehicle | null {
  const vin = ipullUPullCaVin(record);
  if (!vin || !isUsableIPullUPullCaRecord(record)) return null;
  return {
    source: "ipullupullca",
    vin,
    year: Number(record.Year.trim()),
    make: normalizeCanonicalMake(record.Make),
    model: record.Model.trim(),
    color: null,
    stockNumber: record["Stock#"].trim() || null,
    imageUrl: null,
    availableDate: availableDate(record["Date Added"]),
    locationCode: yard.code,
    locationName: yard.name,
    locationCity: yard.city,
    ...normalizeRegion(yard.state),
    lat: yard.lat,
    lng: yard.lng,
    section: null,
    row: record.Row.trim() || null,
    space: null,
    detailsUrl: IPULLUPULLCA_INVENTORY_URL,
    partsUrl: null,
    pricesUrl: IPULLUPULLCA_INVENTORY_URL,
    engine: null,
    trim: null,
    transmission: null,
  };
}
