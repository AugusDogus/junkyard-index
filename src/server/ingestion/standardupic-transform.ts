import { inventoryVinWithCheckDigit } from "./inventory-vin-check-digit";
import { normalizeCanonicalMake } from "./normalization";
import { SourceValidationPolicy } from "./source-validation";
import type { CanonicalVehicle } from "./types";
import type { StandardupicRecord } from "./standardupic-parser";
import {
  STANDARDUPIC_CATALOG,
  STANDARDUPIC_MINIMUM,
  STANDARDUPIC_YARD,
} from "./standardupic-yard-metadata";

export type StandardupicCanonicalVehicle = Omit<CanonicalVehicle, "source"> & {
  source: "standardupic";
};

const usable = (value: string) =>
  value.length > 0 &&
  /[A-Z0-9]/i.test(value) &&
  !/^(?:unknown|other|n\/?a|null|none|undefined)$/i.test(value);

function parseUsDate(raw: string): string | null {
  const match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(raw.trim());
  if (!match) return null;
  const month = match[1]?.padStart(2, "0");
  const day = match[2]?.padStart(2, "0");
  const year = match[3];
  if (!month || !day || !year) return null;
  const iso = `${year}-${month}-${day}`;
  const parsed = new Date(iso + "T00:00:00Z");
  return Number.isFinite(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === iso
    ? iso
    : null;
}

export function standardupicSnapshot(records: readonly StandardupicRecord[]) {
  const vehicles = new Map<string, StandardupicCanonicalVehicle>();
  const observedVins = new Set<string>();
  const claims = new Map<string, Set<string>>();
  const stockClaims = new Map<string, Set<string>>();
  const accounting = {
    recordsProcessed: records.length,
    recordsRejected: 0,
    recordsExcluded: 0,
    duplicateVehicles: 0,
  };

  for (const record of records) {
    if (usable(record.stock)) {
      const values = stockClaims.get(record.stock) ?? new Set<string>();
      values.add(
        JSON.stringify([
          record.vin.toUpperCase(),
          record.year,
          record.make,
          record.model,
        ]),
      );
      stockClaims.set(record.stock, values);
    }
    const vin = inventoryVinWithCheckDigit(record.vin, record.year);
    if (vin) {
      const claimSet = claims.get(vin) ?? new Set<string>();
      claimSet.add(JSON.stringify([record.year, record.make, record.model]));
      claims.set(vin, claimSet);
    }
  }

  // Deterministic ordering across identical VINs: newest parsed date first, then stock number.
  const ordered = [...records].sort((a, b) => {
    const dateA = parseUsDate(a.dateCreated) ?? "";
    const dateB = parseUsDate(b.dateCreated) ?? "";
    return dateB.localeCompare(dateA) || a.stock.localeCompare(b.stock);
  });

  for (const record of ordered) {
    const vin = inventoryVinWithCheckDigit(record.vin, record.year);
    const year = Number(record.year);
    if (
      !vin ||
      /^([A-Z0-9])\1+$/.test(vin) ||
      !/^\d{4}$/.test(record.year) ||
      year < 1886 ||
      year > 2100 ||
      !usable(record.make) ||
      !usable(record.model) ||
      (claims.get(vin)?.size ?? 0) > 1 ||
      (stockClaims.get(record.stock)?.size ?? 0) > 1
    ) {
      accounting.recordsRejected++;
      if (vin) observedVins.add(vin);
      continue;
    }
    if (vehicles.has(vin)) {
      accounting.duplicateVehicles++;
      continue;
    }
    vehicles.set(vin, {
      source: "standardupic",
      vin,
      year,
      make: normalizeCanonicalMake(record.make),
      model: record.model,
      color: usable(record.color) ? record.color : null,
      stockNumber: usable(record.stock) ? record.stock : null,
      imageUrl: null,
      availableDate: parseUsDate(record.dateCreated),
      locationCode: STANDARDUPIC_YARD.code,
      locationName: STANDARDUPIC_YARD.name,
      locationCity: STANDARDUPIC_YARD.city,
      state: "Ontario",
      stateAbbr: "ON",
      lat: STANDARDUPIC_YARD.lat,
      lng: STANDARDUPIC_YARD.lng,
      row: usable(record.row) ? record.row : null,
      section: null,
      space: null,
      detailsUrl: STANDARDUPIC_CATALOG,
      partsUrl: null,
      pricesUrl: null,
      engine: null,
      trim: null,
      transmission: null,
    });
  }

  return {
    vehicles: [...vehicles.values()],
    observedVins: [...observedVins].sort(),
    accounting,
  };
}

export function validateStandardupicSnapshot(
  snapshot: ReturnType<typeof standardupicSnapshot>,
) {
  const a = snapshot.accounting;
  if (
    a.recordsProcessed === 0 ||
    snapshot.vehicles.length < STANDARDUPIC_MINIMUM ||
    a.recordsRejected / a.recordsProcessed >
      SourceValidationPolicy.maximumRejectionRatio ||
    a.duplicateVehicles / a.recordsProcessed >
      SourceValidationPolicy.maximumDuplicateRatio
  )
    throw new Error(
      `Standard Auto Wreckers complete inventory failed its ${STANDARDUPIC_MINIMUM}-donor floor, 10% rejection or 25% duplicate guard`,
    );
}
