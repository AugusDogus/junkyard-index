import { inventoryVinWithCheckDigit } from "./inventory-vin-check-digit";
import { normalizeCanonicalMake } from "./normalization";
import type { PicknpullsaRecord } from "./picknpullsa-parser";
import {
  PICKNPULLSA_CATALOG,
  PICKNPULLSA_MINIMUM,
  PICKNPULLSA_YARD,
} from "./picknpullsa-yard-metadata";
import { SourceValidationPolicy } from "./source-validation";
import type { CanonicalVehicle } from "./types";

export type PicknpullsaCanonicalVehicle = Omit<CanonicalVehicle, "source"> & {
  source: "picknpullsa";
};

const usable = (value: string) =>
  value.length > 0 &&
  /[A-Z0-9]/i.test(value) &&
  !/^(?:unknown|other|n\/?a|null|none|undefined)$/i.test(value);

export function parsePicknpullsaArrivalDate(raw: string): string | null {
  const match = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/.exec(raw.trim());
  if (!match) return null;
  const month = match[1]?.padStart(2, "0");
  const day = match[2]?.padStart(2, "0");
  const yearToken = match[3];
  if (!month || !day || !yearToken) return null;
  const yearNum =
    yearToken.length === 2
      ? Number(yearToken) >= 70
        ? 1900 + Number(yearToken)
        : 2000 + Number(yearToken)
      : Number(yearToken);
  const iso = `${String(yearNum).padStart(4, "0")}-${month}-${day}`;
  const parsed = new Date(`${iso}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === iso
    ? iso
    : null;
}

export function parsePicknpullsaPowertrain(raw: string): {
  engine: string | null;
  transmission: string | null;
} {
  const cleaned = raw.trim();
  if (!cleaned) return { engine: null, transmission: null };
  const slashIndex = cleaned.indexOf("/");
  const rawEngine = (slashIndex >= 0 ? cleaned.slice(0, slashIndex) : cleaned)
    .replace(/^[\s,;-]+|[\s,;-]+$/g, "")
    .trim();
  const rawTrans = (slashIndex >= 0 ? cleaned.slice(slashIndex + 1) : "")
    .replace(/^[\s,;-]+|[\s,;-]+$/g, "")
    .trim();

  const engine = usable(rawEngine) ? rawEngine : null;
  let transmission: string | null = null;
  if (usable(rawTrans)) {
    const upper = rawTrans.toUpperCase();
    if (upper === "AT") transmission = "Automatic";
    else if (upper === "MT") transmission = "Manual";
    else transmission = rawTrans;
  }
  return { engine, transmission };
}

export function picknpullsaSnapshot(records: readonly PicknpullsaRecord[]) {
  const vehicles = new Map<string, PicknpullsaCanonicalVehicle>();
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
    const stock = record.stock.trim();
    if (usable(stock)) {
      const values = stockClaims.get(stock) ?? new Set<string>();
      values.add(
        JSON.stringify([
          record.vin.trim().toUpperCase(),
          record.year.trim(),
          normalizeCanonicalMake(record.make),
          record.model.trim().toUpperCase(),
        ]),
      );
      stockClaims.set(stock, values);
    }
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

  // Deterministic ordering across identical VINs: newest arrival date first, then stock number.
  const ordered = [...records].sort((a, b) => {
    const dateA = parsePicknpullsaArrivalDate(a.arrival) ?? "";
    const dateB = parsePicknpullsaArrivalDate(b.arrival) ?? "";
    return dateB.localeCompare(dateA) || b.stock.localeCompare(a.stock);
  });

  for (const record of ordered) {
    const vin = inventoryVinWithCheckDigit(record.vin, record.year);
    const year = Number(record.year);
    const make = record.make.trim();
    const model = record.model.trim();
    const stock = record.stock.trim();
    if (
      !vin ||
      /^([A-Z0-9])\1+$/.test(vin) ||
      !/^\d{4}$/.test(record.year.trim()) ||
      year < 1886 ||
      year > 2100 ||
      !usable(make) ||
      !usable(model) ||
      (claims.get(vin)?.size ?? 0) > 1 ||
      (usable(stock) && (stockClaims.get(stock)?.size ?? 0) > 1)
    ) {
      accounting.recordsRejected++;
      if (vin) observedVins.add(vin);
      continue;
    }
    if (vehicles.has(vin)) {
      accounting.duplicateVehicles++;
      continue;
    }

    const { engine, transmission } = parsePicknpullsaPowertrain(record.engine);
    const color = record.color.trim();
    const row = record.row.trim();

    vehicles.set(vin, {
      source: "picknpullsa",
      vin,
      year,
      make: normalizeCanonicalMake(make),
      model,
      color: usable(color) ? color : null,
      stockNumber: usable(stock) ? stock : null,
      imageUrl: null,
      availableDate: parsePicknpullsaArrivalDate(record.arrival),
      locationCode: PICKNPULLSA_YARD.code,
      locationName: PICKNPULLSA_YARD.name,
      locationCity: PICKNPULLSA_YARD.city,
      state: "Texas",
      stateAbbr: "TX",
      lat: PICKNPULLSA_YARD.lat,
      lng: PICKNPULLSA_YARD.lng,
      row: usable(row) ? row : null,
      section: null,
      space: null,
      detailsUrl: PICKNPULLSA_CATALOG,
      partsUrl: null,
      pricesUrl: null,
      engine,
      trim: null,
      transmission,
    });
  }

  return {
    vehicles: [...vehicles.values()],
    observedVins: [...observedVins].sort(),
    accounting,
  };
}

export function validatePicknpullsaSnapshot(
  snapshot: ReturnType<typeof picknpullsaSnapshot>,
) {
  const a = snapshot.accounting;
  if (
    a.recordsProcessed === 0 ||
    snapshot.vehicles.length < PICKNPULLSA_MINIMUM ||
    a.recordsRejected / a.recordsProcessed >
      SourceValidationPolicy.maximumRejectionRatio ||
    a.duplicateVehicles / a.recordsProcessed >
      SourceValidationPolicy.maximumDuplicateRatio
  ) {
    throw new Error(
      `Pick-N-Pull San Antonio complete inventory failed its ${PICKNPULLSA_MINIMUM}-donor floor, 10% rejection or 25% duplicate guard (accepted=${snapshot.vehicles.length}, processed=${a.recordsProcessed}, rejected=${a.recordsRejected}, duplicates=${a.duplicateVehicles})`,
    );
  }
}
