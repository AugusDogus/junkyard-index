import { inventoryVinWithCheckDigit } from "./inventory-vin-check-digit";
import type { LuckyselfserveRecord } from "./luckyselfserve-parser";
import {
  LUCKYSELFSERVE_MINIMUM,
  LUCKYSELFSERVE_YARD,
} from "./luckyselfserve-yard-metadata";
import {
  normalizeCanonicalColor,
  normalizeCanonicalMake,
} from "./normalization";
import { SourceValidationPolicy } from "./source-validation";
import type { CanonicalVehicle } from "./types";

export type LuckyselfserveCanonicalVehicle = Omit<
  CanonicalVehicle,
  "source"
> & {
  source: "luckyselfserve";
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

function parseUsDate(raw: string | null | undefined): string | null {
  if (!raw) return null;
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

export function luckyselfserveSnapshot(
  records: readonly LuckyselfserveRecord[],
) {
  const vehicles = new Map<string, LuckyselfserveCanonicalVehicle>();
  const observedVins = new Set<string>();
  const claims = new Map<string, Set<string>>();
  const accounting = {
    recordsProcessed: records.length,
    recordsRejected: 0,
    recordsExcluded: 0,
    duplicateVehicles: 0,
  };

  for (const record of records) {
    const rawYear = record.year?.trim() ?? "";
    const vin =
      record.vin && rawYear
        ? inventoryVinWithCheckDigit(record.vin, rawYear)
        : null;
    if (vin) {
      const claimSet = claims.get(vin) ?? new Set<string>();
      claimSet.add(
        JSON.stringify([
          rawYear,
          normalizeCanonicalMake(record.make ?? ""),
          (record.model ?? "").trim().toUpperCase(),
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

  const maxYear = new Date().getUTCFullYear() + 1;

  for (const record of ordered) {
    const rawYear = record.year?.trim() ?? "";
    const vin =
      record.vin && rawYear
        ? inventoryVinWithCheckDigit(record.vin, rawYear)
        : null;
    const year = /^\d{4}$/.test(rawYear) ? Number(rawYear) : NaN;
    const rawMake = usable(record.make);
    const make = rawMake ? normalizeCanonicalMake(rawMake) : "";
    const model = usable(record.model);

    if (
      !vin ||
      /^([A-Z0-9])\1+$/.test(vin) ||
      !Number.isInteger(year) ||
      year < 1886 ||
      year > maxYear ||
      !make ||
      !model ||
      (claims.get(vin)?.size ?? 0) > 1
    ) {
      accounting.recordsRejected++;
      if (vin) observedVins.add(vin);
      continue;
    }

    observedVins.add(vin);
    if (vehicles.has(vin)) {
      accounting.duplicateVehicles++;
      continue;
    }

    const color = normalizeCanonicalColor(usable(record.color));

    vehicles.set(vin, {
      source: "luckyselfserve",
      vin,
      year,
      make,
      model,
      sourceMake: rawMake,
      sourceModel: model,
      color,
      stockNumber: null,
      imageUrl: record.imageUrl,
      availableDate: parseUsDate(record.dateAdded),
      locationCode: LUCKYSELFSERVE_YARD.code,
      locationName: LUCKYSELFSERVE_YARD.name,
      locationCity: LUCKYSELFSERVE_YARD.city,
      state: "Michigan",
      stateAbbr: LUCKYSELFSERVE_YARD.state,
      lat: LUCKYSELFSERVE_YARD.lat,
      lng: LUCKYSELFSERVE_YARD.lng,
      row: null,
      section: null,
      space: null,
      detailsUrl: record.url,
      partsUrl: null,
      pricesUrl: null,
      engine: usable(record.engine),
      trim: null,
      transmission: usable(record.transmission),
    });
  }

  return {
    vehicles: [...vehicles.values()],
    observedVins: [...observedVins].sort(),
    accounting,
  };
}

export function validateLuckyselfserveSnapshot(
  snapshot: ReturnType<typeof luckyselfserveSnapshot>,
): void {
  const a = snapshot.accounting;
  if (
    a.recordsProcessed === 0 ||
    snapshot.vehicles.length < LUCKYSELFSERVE_MINIMUM ||
    a.recordsRejected / a.recordsProcessed >
      SourceValidationPolicy.maximumRejectionRatio ||
    a.duplicateVehicles / a.recordsProcessed >
      SourceValidationPolicy.maximumDuplicateRatio
  ) {
    throw new Error(
      `Lucky's Self Serve complete inventory failed its ${LUCKYSELFSERVE_MINIMUM}-donor floor, 10% rejection or 25% duplicate guard (accepted=${snapshot.vehicles.length}, processed=${a.recordsProcessed}, rejected=${a.recordsRejected}, duplicates=${a.duplicateVehicles})`,
    );
  }
}
