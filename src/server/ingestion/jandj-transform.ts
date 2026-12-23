import { inventoryVinWithCheckDigit } from "./inventory-vin-check-digit";
import type { JandjDonorRecord } from "./jandj-parser";
import {
  JANDJ_CATALOG,
  JANDJ_MINIMUM,
  JANDJ_YARD,
  jandjStockUrl,
} from "./jandj-yard-metadata";
import {
  normalizeCanonicalColor,
  normalizeCanonicalMake,
} from "./normalization";
import { SourceValidationPolicy } from "./source-validation";
import type { CanonicalVehicle } from "./types";

export type JandjCanonicalVehicle = Omit<CanonicalVehicle, "source"> & {
  source: "jandj";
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

export function jandjSnapshot(
  donors: readonly JandjDonorRecord[],
  productsWithoutVin = 0,
) {
  const vehicles = new Map<string, JandjCanonicalVehicle>();
  const observedVins = new Set<string>();
  const accounting = {
    recordsProcessed: donors.length,
    recordsRejected: 0,
    recordsExcluded: 0,
    duplicateVehicles: 0,
  };

  // Deterministic ordering by newest listed date first, then stock, then VIN.
  const ordered = [...donors].sort((a, b) => {
    const dateA = a.latestListedDate ?? "";
    const dateB = b.latestListedDate ?? "";
    if (dateA !== dateB) return dateB.localeCompare(dateA);
    const stockA = a.stockNumber ?? "";
    const stockB = b.stockNumber ?? "";
    if (stockA !== stockB) return stockA.localeCompare(stockB);
    return a.vin.localeCompare(b.vin);
  });

  const maxYear = new Date().getUTCFullYear() + 1;

  for (const donor of ordered) {
    const year = donor.year;
    const make = normalizeCanonicalMake(donor.make);
    const model = usable(donor.model);
    const vin =
      year !== null
        ? inventoryVinWithCheckDigit(donor.vin, String(year))
        : null;

    if (
      donor.conflictingClaim ||
      !vin ||
      year === null ||
      year < 1900 ||
      year > maxYear ||
      !make ||
      !model
    ) {
      accounting.recordsRejected++;
      continue;
    }

    observedVins.add(vin);
    if (vehicles.has(vin)) {
      accounting.duplicateVehicles++;
      continue;
    }

    const stockNumber = usable(donor.stockNumber);
    const color = normalizeCanonicalColor(usable(donor.color));

    vehicles.set(vin, {
      source: "jandj",
      vin,
      year,
      make,
      model,
      sourceMake: donor.make.trim() || null,
      sourceModel: model,
      color,
      stockNumber,
      imageUrl: null,
      availableDate: donor.earliestListedDate ?? donor.latestListedDate,
      locationCode: JANDJ_YARD.code,
      locationName: JANDJ_YARD.name,
      locationCity: JANDJ_YARD.city,
      state: "Ohio",
      stateAbbr: JANDJ_YARD.state,
      lat: JANDJ_YARD.lat,
      lng: JANDJ_YARD.lng,
      row: null,
      section: null,
      space: null,
      detailsUrl: stockNumber ? jandjStockUrl(stockNumber) : JANDJ_CATALOG,
      partsUrl: null,
      pricesUrl: null,
      engine: usable(donor.engine),
      trim: usable(donor.trim),
      transmission: usable(donor.transmission),
    });
  }

  return {
    vehicles: [...vehicles.values()],
    observedVins: [...observedVins],
    accounting,
    productsWithoutVin,
  };
}

export function validateJandjSnapshot(
  snapshot: ReturnType<typeof jandjSnapshot>,
): void {
  const a = snapshot.accounting;
  if (
    a.recordsProcessed === 0 ||
    snapshot.vehicles.length < JANDJ_MINIMUM ||
    a.recordsRejected / a.recordsProcessed >
      SourceValidationPolicy.maximumRejectionRatio ||
    a.duplicateVehicles / a.recordsProcessed >
      SourceValidationPolicy.maximumDuplicateRatio
  ) {
    throw new Error(
      `J & J Auto Wrecking complete inventory failed its ${JANDJ_MINIMUM}-donor floor (${snapshot.vehicles.length} valid), 10% rejection or 25% duplicate guard`,
    );
  }
}
