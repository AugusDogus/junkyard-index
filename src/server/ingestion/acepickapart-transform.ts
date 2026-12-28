import { VehicleKey } from "@junkyard-index/inventory/vehicle-key";
import type { AcepickapartRecord } from "./acepickapart-parser";
import {
  ACEPICKAPART_MINIMUM,
  ACEPICKAPART_YARD,
} from "./acepickapart-yard-metadata";
import { normalizeCanonicalMake } from "./normalization";
import { SourceValidationPolicy } from "./source-validation";
import type { CanonicalVehicle } from "./types";

export type AcepickapartCanonicalVehicle = Omit<CanonicalVehicle, "source"> & {
  source: "acepickapart";
};

const usable = (value: string | null | undefined): string | null => {
  if (!value) return null;
  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed.length > 200 ||
    !/[A-Z0-9]/i.test(trimmed) ||
    /^(?:unknown|other|n\/?a|null|none|undefined|not\s+available|[-?]+)$/i.test(
      trimmed,
    )
  ) {
    return null;
  }
  return trimmed;
};

function formatColor(raw: string | null): string | null {
  const value = usable(raw);
  if (!value) return null;
  return value.toLowerCase().replace(/\b[a-z]/g, (ch) => ch.toUpperCase());
}

function formatEngine(raw: string | null): string | null {
  const value = usable(raw);
  if (!value || /^CYL-?$/i.test(value)) return null;
  return value;
}

function syntheticKeyForStock(stockNumber: string): string | null {
  return VehicleKey.format({
    source: ACEPICKAPART_YARD.source,
    yard: ACEPICKAPART_YARD.code,
    yardId: stockNumber,
    gen: 1,
  });
}

export function acepickapartSnapshot(records: readonly AcepickapartRecord[]) {
  const vehicles = new Map<string, AcepickapartCanonicalVehicle>();
  const claims = new Map<string, Set<string>>();
  const accounting = {
    recordsProcessed: 0,
    recordsRejected: 0,
    recordsExcluded: 0,
    duplicateVehicles: 0,
  };

  const inYardRecords: AcepickapartRecord[] = [];
  for (const record of records) {
    // Count every row (including excluded pre-yard rows) in recordsProcessed so
    // connectorChunkMetrics (which subtracts recordsExcluded) reports exact eligible totals.
    accounting.recordsProcessed++;
    if (!record.inYard) {
      accounting.recordsExcluded++;
      continue;
    }
    inYardRecords.push(record);
    const key = syntheticKeyForStock(record.stockNumber);
    const rawMake = usable(record.make);
    const model = usable(record.model);
    if (key && record.year !== null && rawMake && model) {
      const claimSet = claims.get(key) ?? new Set<string>();
      claimSet.add(
        JSON.stringify([
          record.year,
          normalizeCanonicalMake(rawMake),
          model.toUpperCase(),
        ]),
      );
      claims.set(key, claimSet);
    }
  }

  // Deterministic ordering across identical stock numbers: newest date first,
  // photo-bearing first, then stockNumber.
  const ordered = [...inYardRecords].sort((a, b) => {
    const dateCmp = (b.availableDate ?? "").localeCompare(
      a.availableDate ?? "",
    );
    if (dateCmp !== 0) return dateCmp;
    const imgCmp = Number(b.imageUrl !== null) - Number(a.imageUrl !== null);
    if (imgCmp !== 0) return imgCmp;
    return a.stockNumber.localeCompare(b.stockNumber);
  });

  const maxYear = new Date().getUTCFullYear() + 1;

  for (const record of ordered) {
    const key = syntheticKeyForStock(record.stockNumber);
    const rawMake = usable(record.make);
    const make = rawMake ? normalizeCanonicalMake(rawMake) : "";
    const model = usable(record.model);

    if (
      !key ||
      record.year === null ||
      !Number.isInteger(record.year) ||
      record.year < 1886 ||
      record.year > maxYear ||
      !make ||
      !model ||
      (claims.get(key)?.size ?? 0) > 1
    ) {
      // Synthetic keys must never appear as observed-only entries in planYardChanges.
      accounting.recordsRejected++;
      continue;
    }

    if (vehicles.has(key)) {
      accounting.duplicateVehicles++;
      continue;
    }

    vehicles.set(key, {
      source: "acepickapart",
      vin: key,
      year: record.year,
      make,
      model,
      sourceMake: rawMake,
      sourceModel: model,
      color: formatColor(record.color),
      stockNumber: usable(record.stockNumber),
      imageUrl: record.imageUrl,
      availableDate: record.availableDate,
      locationCode: ACEPICKAPART_YARD.code,
      locationName: ACEPICKAPART_YARD.name,
      locationCity: ACEPICKAPART_YARD.city,
      state: "Florida",
      stateAbbr: ACEPICKAPART_YARD.state,
      lat: ACEPICKAPART_YARD.lat,
      lng: ACEPICKAPART_YARD.lng,
      row: usable(record.row),
      section: null,
      space: null,
      detailsUrl: null,
      partsUrl: null,
      pricesUrl: null,
      engine: formatEngine(record.engine),
      trim: null,
      transmission: usable(record.transmission),
    });
  }

  return {
    vehicles: [...vehicles.values()],
    observedVins: [...vehicles.keys()].sort(),
    accounting,
  };
}

export function validateAcepickapartSnapshot(
  snapshot: ReturnType<typeof acepickapartSnapshot>,
): void {
  const a = snapshot.accounting;
  const eligible = a.recordsProcessed - a.recordsExcluded;
  if (
    eligible <= 0 ||
    snapshot.vehicles.length < ACEPICKAPART_MINIMUM ||
    a.recordsRejected / eligible >
      SourceValidationPolicy.maximumRejectionRatio ||
    a.duplicateVehicles / eligible >
      SourceValidationPolicy.maximumDuplicateRatio
  ) {
    throw new Error(
      `Ace Pick-A-Part complete inventory failed its ${ACEPICKAPART_MINIMUM}-donor floor, 10% rejection or 25% duplicate guard (accepted=${snapshot.vehicles.length}, eligible=${eligible}, processed=${a.recordsProcessed}, rejected=${a.recordsRejected}, excluded=${a.recordsExcluded}, duplicates=${a.duplicateVehicles})`,
    );
  }
}
