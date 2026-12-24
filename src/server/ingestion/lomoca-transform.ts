import { inventoryVinWithCheckDigit } from "./inventory-vin-check-digit";
import type { LomocaRecord } from "./lomoca-parser";
import { LOMOCA_MINIMUM, LOMOCA_YARD } from "./lomoca-yard-metadata";
import { normalizeCanonicalMake } from "./normalization";
import { SourceValidationPolicy } from "./source-validation";
import type { CanonicalVehicle } from "./types";

export type LomocaCanonicalVehicle = Omit<CanonicalVehicle, "source"> & {
  source: "lomoca";
};

const NON_ROAD_EQUIPMENT_MAKES = new Set([
  "caterpillar",
  "john deere",
  "hyster",
  "komatsu",
  "bobcat",
  "case",
  "jcb",
  "kubota",
]);

// Longest-first known make prefixes on Lomoca truck titles (`YYYY <Make> <Model>`).
const KNOWN_MAKE_PREFIXES: readonly (readonly [prefix: string, canonical: string])[] = [
  ["American LaFrance", "American LaFrance"],
  ["IC Corporation", "IC Corporation"],
  ["GM/Chev (HD)", "GMC"],
  ["Western Star", "Western Star"],
  ["Crane Carrier", "Crane Carrier"],
  ["Freightliner", "Freightliner"],
  ["International", "International"],
  ["Mercedes-Benz", "Mercedes-Benz"],
  ["Diamond Reo", "Diamond Reo"],
  ["Mitsubishi", "Mitsubishi"],
  ["John Deere", "John Deere"],
  ["Caterpillar", "Caterpillar"],
  ["Peterbilt", "Peterbilt"],
  ["Blue Bird", "Blue Bird"],
  ["Chevrolet", "Chevrolet"],
  ["Kenworth", "Kenworth"],
  ["Sterling", "Sterling"],
  ["Capacity", "Capacity"],
  ["WhiteGMC", "WhiteGMC"],
  ["Autocar", "Autocar"],
  ["Oshkosh", "Oshkosh"],
  ["Spartan", "Spartan"],
  ["Komatsu", "Komatsu"],
  ["Ottawa", "Ottawa"],
  ["Pierce", "Pierce"],
  ["Thomas", "Thomas"],
  ["Hyster", "Hyster"],
  ["Volvo", "Volvo"],
  ["Isuzu", "Isuzu"],
  ["Dodge", "Dodge"],
  ["Mack", "Mack"],
  ["Hino", "Hino"],
  ["Ford", "Ford"],
  ["GMC", "GMC"],
  ["Ram", "Ram"],
  ["UD", "UD"],
];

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

interface ParsedTitle {
  readonly rawYear: string;
  readonly year: number;
  readonly rawMake: string;
  readonly model: string;
}

function parseLomocaTitle(title: string): ParsedTitle | null {
  const match = /^(\d{4})\s+(.+)$/.exec(title.trim());
  if (!match?.[1] || !match[2]) return null;
  const rawYear = match[1];
  const year = Number(rawYear);
  const rest = match[2].trim();
  if (!Number.isInteger(year) || !rest) return null;

  const lowerRest = rest.toLowerCase();
  for (const [prefix, canonical] of KNOWN_MAKE_PREFIXES) {
    const lowerPrefix = prefix.toLowerCase();
    if (
      lowerRest === lowerPrefix ||
      lowerRest.startsWith(`${lowerPrefix} `)
    ) {
      const model = rest.slice(prefix.length).trim();
      return { rawYear, year, rawMake: canonical, model };
    }
  }

  const firstSpace = rest.indexOf(" ");
  if (firstSpace === -1) {
    return { rawYear, year, rawMake: rest, model: "" };
  }
  return {
    rawYear,
    year,
    rawMake: rest.slice(0, firstSpace).trim(),
    model: rest.slice(firstSpace + 1).trim(),
  };
}

function isExcludedNonVehicle(
  record: LomocaRecord,
  parsed: ParsedTitle | null,
): boolean {
  const vinTrim = (record.vin ?? "").trim();
  // Loose standalone core engines listed in the truck catalog are not donor vehicles.
  if (/^core\s+engine$/i.test(vinTrim)) return true;
  if (/\bforklift\b/i.test(vinTrim)) return true;
  if (/^\d{4}\s+core\s+engine\b/i.test(record.title.trim())) return true;
  if (parsed && NON_ROAD_EQUIPMENT_MAKES.has(parsed.rawMake.toLowerCase())) {
    return true;
  }
  return false;
}

export function lomocaSnapshot(records: readonly LomocaRecord[]) {
  const vehicles = new Map<string, LomocaCanonicalVehicle>();
  const observedVins = new Set<string>();
  const claims = new Map<string, Set<string>>();
  const accounting = {
    recordsProcessed: 0,
    recordsRejected: 0,
    recordsExcluded: 0,
    duplicateVehicles: 0,
  };

  const eligible: { record: LomocaRecord; parsed: ParsedTitle | null }[] = [];
  for (const record of records) {
    const parsed = parseLomocaTitle(record.title);
    if (isExcludedNonVehicle(record, parsed)) {
      accounting.recordsExcluded++;
      continue;
    }
    accounting.recordsProcessed++;
    eligible.push({ record, parsed });

    const vin =
      record.vin && parsed
        ? inventoryVinWithCheckDigit(record.vin, parsed.rawYear)
        : null;
    if (vin && parsed) {
      const claimSet = claims.get(vin) ?? new Set<string>();
      claimSet.add(
        JSON.stringify([
          parsed.rawYear,
          normalizeCanonicalMake(parsed.rawMake),
          parsed.model.toUpperCase(),
        ]),
      );
      claims.set(vin, claimSet);
    }
  }

  // Deterministic ordering across identical VINs: highest WP listing id (newest entry) first.
  const ordered = [...eligible].sort(
    (a, b) => Number(b.record.id) - Number(a.record.id),
  );

  const maxYear = new Date().getUTCFullYear() + 1;

  for (const { record, parsed } of ordered) {
    const vin =
      record.vin && parsed
        ? inventoryVinWithCheckDigit(record.vin, parsed.rawYear)
        : null;
    const rawMake = parsed ? usable(parsed.rawMake) : null;
    const make = rawMake ? normalizeCanonicalMake(rawMake) : "";
    const model = parsed ? usable(parsed.model) : null;

    if (
      !parsed ||
      !vin ||
      /^([A-Z0-9])\1+$/.test(vin) ||
      !Number.isInteger(parsed.year) ||
      parsed.year < 1886 ||
      parsed.year > maxYear ||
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

    vehicles.set(vin, {
      source: "lomoca",
      vin,
      year: parsed.year,
      make,
      model,
      sourceMake: rawMake,
      sourceModel: model,
      color: null,
      stockNumber: usable(record.stockNumber),
      imageUrl: record.imageUrl,
      availableDate: null,
      locationCode: LOMOCA_YARD.code,
      locationName: LOMOCA_YARD.name,
      locationCity: LOMOCA_YARD.city,
      state: "Ontario",
      stateAbbr: LOMOCA_YARD.state,
      lat: LOMOCA_YARD.lat,
      lng: LOMOCA_YARD.lng,
      row: null,
      section: null,
      space: null,
      detailsUrl: record.url,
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

export function validateLomocaSnapshot(
  snapshot: ReturnType<typeof lomocaSnapshot>,
): void {
  const a = snapshot.accounting;
  if (
    a.recordsProcessed === 0 ||
    snapshot.vehicles.length < LOMOCA_MINIMUM ||
    a.recordsRejected / a.recordsProcessed >
      SourceValidationPolicy.maximumRejectionRatio ||
    a.duplicateVehicles / a.recordsProcessed >
      SourceValidationPolicy.maximumDuplicateRatio
  ) {
    throw new Error(
      `Lomoca Heavy Truck Parts complete inventory failed its ${LOMOCA_MINIMUM}-donor floor, 10% rejection or 25% duplicate guard (accepted=${snapshot.vehicles.length}, processed=${a.recordsProcessed}, rejected=${a.recordsRejected}, duplicates=${a.duplicateVehicles})`,
    );
  }
}
