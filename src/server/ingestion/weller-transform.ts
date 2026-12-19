import { inventoryVinWithCheckDigit } from "./inventory-vin-check-digit";
import { normalizeCanonicalMake } from "./normalization";
import { SourceValidationPolicy } from "./source-validation";
import type { CanonicalVehicle } from "./types";
import type { WellerRecord } from "./weller-parser";
import { WELLER_MINIMUM, WELLER_YARD } from "./weller-yard-metadata";

export type WellerCanonicalVehicle = Omit<CanonicalVehicle, "source"> & {
  source: "weller";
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

export function wellerSnapshot(records: readonly WellerRecord[]) {
  const vehicles = new Map<string, WellerCanonicalVehicle>();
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
      claimSet.add(
        JSON.stringify([
          record.year.trim(),
          normalizeCanonicalMake(record.make),
          record.model.trim().toUpperCase(),
        ]),
      );
      claims.set(vin, claimSet);
    }
  }

  // Deterministic ordering across identical VINs: newest date added first, then highest listing id.
  const ordered = [...records].sort((a, b) => {
    const dateA = parseUsDate(a.dateAdded) ?? "";
    const dateB = parseUsDate(b.dateAdded) ?? "";
    return dateB.localeCompare(dateA) || Number(b.id) - Number(a.id);
  });

  for (const record of ordered) {
    const vin = inventoryVinWithCheckDigit(record.vin, record.year);
    const year = Number(record.year);
    const make = record.make.trim();
    const model = record.model.trim();
    if (
      !vin ||
      /^([A-Z0-9])\1+$/.test(vin) ||
      !/^\d{4}$/.test(record.year.trim()) ||
      year < 1886 ||
      year > 2100 ||
      !usable(make) ||
      !usable(model) ||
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
      source: "weller",
      vin,
      year,
      make: normalizeCanonicalMake(make),
      model,
      color: record.color && usable(record.color) ? record.color : null,
      stockNumber: null,
      imageUrl: record.imageUrl,
      availableDate: parseUsDate(record.dateAdded),
      locationCode: WELLER_YARD.code,
      locationName: WELLER_YARD.name,
      locationCity: WELLER_YARD.city,
      state: "Michigan",
      stateAbbr: "MI",
      lat: WELLER_YARD.lat,
      lng: WELLER_YARD.lng,
      row: null,
      section: null,
      space: null,
      detailsUrl: record.url,
      partsUrl: null,
      pricesUrl: null,
      engine: record.engine && usable(record.engine) ? record.engine : null,
      trim: null,
      transmission:
        record.transmission && usable(record.transmission)
          ? record.transmission
          : null,
    });
  }

  return {
    vehicles: [...vehicles.values()],
    observedVins: [...observedVins].sort(),
    accounting,
  };
}

export function validateWellerSnapshot(
  snapshot: ReturnType<typeof wellerSnapshot>,
) {
  const a = snapshot.accounting;
  if (
    a.recordsProcessed === 0 ||
    snapshot.vehicles.length < WELLER_MINIMUM ||
    a.recordsRejected / a.recordsProcessed >
      SourceValidationPolicy.maximumRejectionRatio ||
    a.duplicateVehicles / a.recordsProcessed >
      SourceValidationPolicy.maximumDuplicateRatio
  ) {
    throw new Error(
      `Weller Self Serve complete inventory failed its ${WELLER_MINIMUM}-donor floor, 10% rejection or 25% duplicate guard (accepted=${snapshot.vehicles.length}, processed=${a.recordsProcessed}, rejected=${a.recordsRejected}, duplicates=${a.duplicateVehicles})`,
    );
  }
}
