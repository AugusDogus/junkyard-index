import type { CfpickandpayRecord } from "./cfpickandpay-parser";
import {
  CFPICKANDPAY_CATALOG,
  CFPICKANDPAY_MINIMUM,
  CFPICKANDPAY_YARD,
} from "./cfpickandpay-yard-metadata";
import { inventoryVinWithCheckDigit } from "./inventory-vin-check-digit";
import { normalizeCanonicalMake } from "./normalization";
import { SourceValidationPolicy } from "./source-validation";
import type { CanonicalVehicle } from "./types";

export type CfpickandpayCanonicalVehicle = Omit<CanonicalVehicle, "source"> & {
  source: "cfpickandpay";
};

const usable = (value: string) =>
  value.length > 0 &&
  /[A-Z0-9]/i.test(value) &&
  !/^(?:unknown|other|n\/?a|null|none|undefined)$/i.test(value);

export function parseCfpickandpayDate(raw: string): string | null {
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

export function cfpickandpaySnapshot(records: readonly CfpickandpayRecord[]) {
  const vehicles = new Map<string, CfpickandpayCanonicalVehicle>();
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
    const dateA = parseCfpickandpayDate(a.arrived) ?? "";
    const dateB = parseCfpickandpayDate(b.arrived) ?? "";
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
      source: "cfpickandpay",
      vin,
      year,
      make: normalizeCanonicalMake(record.make),
      model: record.model,
      color: usable(record.color) ? record.color : null,
      stockNumber: null,
      imageUrl: null,
      availableDate: parseCfpickandpayDate(record.arrived),
      locationCode: CFPICKANDPAY_YARD.code,
      locationName: CFPICKANDPAY_YARD.name,
      locationCity: CFPICKANDPAY_YARD.city,
      state: "Florida",
      stateAbbr: "FL",
      lat: CFPICKANDPAY_YARD.lat,
      lng: CFPICKANDPAY_YARD.lng,
      row: usable(record.row) ? record.row : null,
      section: null,
      space: null,
      detailsUrl: CFPICKANDPAY_CATALOG,
      partsUrl: null,
      pricesUrl: null,
      engine: usable(record.engine) ? record.engine : null,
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

export function validateCfpickandpaySnapshot(
  snapshot: ReturnType<typeof cfpickandpaySnapshot>,
) {
  const a = snapshot.accounting;
  if (
    a.recordsProcessed === 0 ||
    snapshot.vehicles.length < CFPICKANDPAY_MINIMUM ||
    a.recordsRejected / a.recordsProcessed >
      SourceValidationPolicy.maximumRejectionRatio ||
    a.duplicateVehicles / a.recordsProcessed >
      SourceValidationPolicy.maximumDuplicateRatio
  )
    throw new Error(
      `Central Florida Pick & Pay complete inventory failed its ${CFPICKANDPAY_MINIMUM}-donor floor, 10% rejection or 25% duplicate guard`,
    );
}
