import type { EwepulletRecord } from "./ewepullet-parser";
import {
  EWEPULLET_MINIMUM,
  EWEPULLET_YARD,
  ewepulletVehicleUrl,
} from "./ewepullet-yard-metadata";
import { inventoryVinWithCheckDigit } from "./inventory-vin-check-digit";
import { normalizeCanonicalMake } from "./normalization";
import { SourceValidationPolicy } from "./source-validation";
import type { CanonicalVehicle } from "./types";

export type EwepulletCanonicalVehicle = Omit<CanonicalVehicle, "source"> & {
  source: "ewepullet";
};

const usable = (value: string | null | undefined): string | null => {
  if (!value) return null;
  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed.length > 200 ||
    !/[A-Z0-9]/i.test(trimmed) ||
    /^(?:unknown|other|n\/?a|null|none|undefined|[-?]+)$/i.test(trimmed)
  ) {
    return null;
  }
  return trimmed;
};

export function parseEwepulletDate(raw: string): string | null {
  const trimmed = raw.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return null;
  const parsed = new Date(`${trimmed}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === trimmed
    ? trimmed
    : null;
}

export function ewepulletSnapshot(records: readonly EwepulletRecord[]) {
  const vehicles = new Map<string, EwepulletCanonicalVehicle>();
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
    if (vin && !/^([A-Z0-9])\1+$/.test(vin)) {
      const claimSet = claims.get(vin) ?? new Set<string>();
      claimSet.add(
        JSON.stringify([
          record.year.trim(),
          normalizeCanonicalMake(record.make).toUpperCase(),
          record.model.trim().toUpperCase(),
        ]),
      );
      claims.set(vin, claimSet);
    }
  }

  // Deterministic ordering across identical VINs: newest date first, then Fresh Set,
  // then photo presence, then stock number, then yard row.
  const ordered = [...records].sort((a, b) => {
    const dateA = parseEwepulletDate(a.arrived) ?? "";
    const dateB = parseEwepulletDate(b.arrived) ?? "";
    if (dateA !== dateB) return dateB.localeCompare(dateA);
    if (a.freshSet !== b.freshSet) return a.freshSet ? -1 : 1;
    const hasImgA = a.imageUrl ? 1 : 0;
    const hasImgB = b.imageUrl ? 1 : 0;
    if (hasImgA !== hasImgB) return hasImgB - hasImgA;
    if (a.stockNumber !== b.stockNumber) {
      return a.stockNumber.localeCompare(b.stockNumber);
    }
    return a.row.localeCompare(b.row);
  });

  const maxYear = new Date().getUTCFullYear() + 1;

  for (const record of ordered) {
    const vin = inventoryVinWithCheckDigit(record.vin, record.year);
    const year = /^\d{4}$/.test(record.year.trim())
      ? Number(record.year.trim())
      : NaN;
    const make = normalizeCanonicalMake(record.make);
    const model = usable(record.model);

    if (
      !vin ||
      /^([A-Z0-9])\1+$/.test(vin) ||
      !Number.isSafeInteger(year) ||
      year < 1886 ||
      year > maxYear ||
      !usable(make) ||
      !model ||
      (claims.get(vin)?.size ?? 0) > 1
    ) {
      accounting.recordsRejected++;
      if (vin && !/^([A-Z0-9])\1+$/.test(vin)) observedVins.add(vin);
      continue;
    }

    observedVins.add(vin);
    if (vehicles.has(vin)) {
      accounting.duplicateVehicles++;
      continue;
    }

    vehicles.set(vin, {
      source: "ewepullet",
      vin,
      year,
      make,
      model,
      sourceMake: record.make.trim() || null,
      sourceModel: model,
      color: null,
      stockNumber: usable(record.stockNumber),
      imageUrl: record.imageUrl,
      availableDate: parseEwepulletDate(record.arrived),
      locationCode: EWEPULLET_YARD.code,
      locationName: EWEPULLET_YARD.name,
      locationCity: EWEPULLET_YARD.city,
      state: "South Dakota",
      stateAbbr: EWEPULLET_YARD.state,
      lat: EWEPULLET_YARD.lat,
      lng: EWEPULLET_YARD.lng,
      row: usable(record.row),
      section: null,
      space: null,
      detailsUrl: ewepulletVehicleUrl(vin),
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

export function validateEwepulletSnapshot(
  snapshot: ReturnType<typeof ewepulletSnapshot>,
): void {
  const a = snapshot.accounting;
  if (
    a.recordsProcessed === 0 ||
    snapshot.vehicles.length < EWEPULLET_MINIMUM ||
    a.recordsRejected / a.recordsProcessed >
      SourceValidationPolicy.maximumRejectionRatio ||
    a.duplicateVehicles / a.recordsProcessed >
      SourceValidationPolicy.maximumDuplicateRatio
  ) {
    throw new Error(
      `Nordstrom's Ewe Pullet complete inventory failed its ${EWEPULLET_MINIMUM}-donor floor (${snapshot.vehicles.length} valid), 10% rejection or 25% duplicate guard`,
    );
  }
}
