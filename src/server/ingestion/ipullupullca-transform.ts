import { inventoryVinWithCheckDigit } from "./inventory-vin-check-digit";
import { normalizeCanonicalMake } from "./normalization";
import { SourceValidationPolicy } from "./source-validation";
import type { CanonicalVehicle } from "./types";
import type { IPullUPullCaRecord } from "./ipullupullca-parser";
import {
  IPULLUPULLCA_CATALOG,
  IPULLUPULLCA_MINIMUM,
  IPULLUPULLCA_YARD,
} from "./ipullupullca-yard-metadata";

export type IPullUPullCaCanonicalVehicle = Omit<CanonicalVehicle, "source"> & {
  source: "ipullupullca";
};

const usable = (value: string) =>
  value.length > 0 &&
  /[A-Z0-9]/i.test(value) &&
  !/^(?:unknown|other|n\/?a|null|none|undefined)$/i.test(value);

function parseIsoDate(raw: string): string | null {
  const trimmed = raw.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return null;
  const parsed = new Date(trimmed + "T00:00:00Z");
  return Number.isFinite(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === trimmed
    ? trimmed
    : null;
}

export function ipullupullcaSnapshot(records: readonly IPullUPullCaRecord[]) {
  const vehicles = new Map<string, IPullUPullCaCanonicalVehicle>();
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

  // Deterministic ordering across identical VINs: newest date first, then stock number.
  const ordered = [...records].sort(
    (a, b) => b.date.localeCompare(a.date) || a.stock.localeCompare(b.stock),
  );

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
      source: "ipullupullca",
      vin,
      year,
      make: normalizeCanonicalMake(record.make),
      model: record.model,
      color: null,
      stockNumber: usable(record.stock) ? record.stock : null,
      imageUrl: record.imageUrl.trim() ? record.imageUrl.trim() : null,
      availableDate: parseIsoDate(record.date),
      locationCode: IPULLUPULLCA_YARD.code,
      locationName: IPULLUPULLCA_YARD.name,
      locationCity: IPULLUPULLCA_YARD.city,
      state: "Alberta",
      stateAbbr: "AB",
      lat: IPULLUPULLCA_YARD.lat,
      lng: IPULLUPULLCA_YARD.lng,
      row: usable(record.row) ? record.row : null,
      section: null,
      space: null,
      detailsUrl: IPULLUPULLCA_CATALOG,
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

export function validateIPullUPullCaSnapshot(
  snapshot: ReturnType<typeof ipullupullcaSnapshot>,
) {
  const a = snapshot.accounting;
  if (
    a.recordsProcessed === 0 ||
    snapshot.vehicles.length < IPULLUPULLCA_MINIMUM ||
    a.recordsRejected / a.recordsProcessed >
      SourceValidationPolicy.maximumRejectionRatio ||
    a.duplicateVehicles / a.recordsProcessed >
      SourceValidationPolicy.maximumDuplicateRatio
  )
    throw new Error(
      `iPull-uPull Canada complete inventory failed its ${IPULLUPULLCA_MINIMUM}-donor floor, 10% rejection or 25% duplicate guard`,
    );
}
