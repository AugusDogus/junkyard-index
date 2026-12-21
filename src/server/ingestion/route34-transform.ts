import { inventoryVinWithCheckDigit } from "./inventory-vin-check-digit";
import { normalizeCanonicalMake } from "./normalization";
import type { Route34Record } from "./route34-parser";
import {
  ROUTE34_CATALOG,
  ROUTE34_MINIMUM,
  ROUTE34_YARD,
} from "./route34-yard-metadata";
import { SourceValidationPolicy } from "./source-validation";
import type { CanonicalVehicle } from "./types";

export type Route34CanonicalVehicle = Omit<CanonicalVehicle, "source"> & {
  source: "route34";
};

const usable = (value: string) =>
  value.length > 0 &&
  /[A-Z0-9]/i.test(value) &&
  !/^(?:unknown|other|n\/?a|null|none|undefined)$/i.test(value);

export function parseRoute34Date(raw: string): string | null {
  const match = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/.exec(raw.trim());
  if (!match) return null;
  const month = match[1]?.padStart(2, "0");
  const day = match[2]?.padStart(2, "0");
  const rawYear = match[3];
  if (!month || !day || !rawYear) return null;
  const year = rawYear.length === 2 ? `20${rawYear}` : rawYear;
  const iso = `${year}-${month}-${day}`;
  const parsed = new Date(`${iso}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === iso
    ? iso
    : null;
}

export function route34Snapshot(records: readonly Route34Record[]) {
  const vehicles = new Map<string, Route34CanonicalVehicle>();
  const observedVins = new Set<string>();
  const claims = new Map<string, Set<string>>();
  const accounting = {
    recordsProcessed: records.length,
    recordsRejected: 0,
    recordsExcluded: 0,
    duplicateVehicles: 0,
  };

  for (const record of records) {
    const vin = inventoryVinWithCheckDigit(record.vin, record.year);
    if (vin) {
      const claimSet = claims.get(vin) ?? new Set<string>();
      claimSet.add(JSON.stringify([record.year, record.make, record.model]));
      claims.set(vin, claimSet);
    }
  }

  // Deterministic ordering across identical VINs: newest parsed date first, then row.
  const ordered = [...records].sort((a, b) => {
    const dateA = parseRoute34Date(a.arrived) ?? "";
    const dateB = parseRoute34Date(b.arrived) ?? "";
    return dateB.localeCompare(dateA) || a.row.localeCompare(b.row);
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
      (claims.get(vin)?.size ?? 0) > 1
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
      source: "route34",
      vin,
      year,
      make: normalizeCanonicalMake(record.make),
      model: record.model,
      color: usable(record.color) ? record.color : null,
      stockNumber: null,
      imageUrl: null,
      availableDate: parseRoute34Date(record.arrived),
      locationCode: ROUTE34_YARD.code,
      locationName: ROUTE34_YARD.name,
      locationCity: ROUTE34_YARD.city,
      state: "New York",
      stateAbbr: "NY",
      lat: ROUTE34_YARD.lat,
      lng: ROUTE34_YARD.lng,
      row: usable(record.row) ? record.row : null,
      section: null,
      space: null,
      detailsUrl: ROUTE34_CATALOG,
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

export function validateRoute34Snapshot(
  snapshot: ReturnType<typeof route34Snapshot>,
) {
  const a = snapshot.accounting;
  if (
    a.recordsProcessed === 0 ||
    snapshot.vehicles.length < ROUTE34_MINIMUM ||
    a.recordsRejected / a.recordsProcessed >
      SourceValidationPolicy.maximumRejectionRatio ||
    a.duplicateVehicles / a.recordsProcessed >
      SourceValidationPolicy.maximumDuplicateRatio
  )
    throw new Error(
      `Route 34 U-PULL-M complete inventory failed its ${ROUTE34_MINIMUM}-donor floor, 10% rejection or 25% duplicate guard`,
    );
}
