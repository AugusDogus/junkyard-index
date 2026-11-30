import { normalizeCanonicalMake } from "@junkyard-index/inventory/canonical-make";
import { normalizeCanonicalColor } from "../inventory-color.ts";
import { inventoryVin } from "../inventory-vin.ts";
import { CHASENCARS_YARD, CHASENCARS_CATALOG, CHASENCARS_MINIMUM_INVENTORY } from "./yard.ts";
import type { ChaseCatalog, ChaseRow } from "./documents.ts";

function optionalText(value: string): string | null {
  const text = value.trim();

  return !text ||
    text.length > 100 ||
    /[<>]/.test(text) ||
    [...text].some((character) => character.charCodeAt(0) < 32) ||
    /^(?:other|unknown|n\/?a|none|null|undefined|[-?]+)$/i.test(text)
    ? null
    : text;
}

function calendarDate(year: number, month: number, day: number): string | null {
  const date = new Date(Date.UTC(year, month - 1, day));

  return year >= 1886 &&
    year <= 2100 &&
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
    ? date.toISOString().slice(0, 10)
    : null;
}

function vehicle(
  vin: string,
  year: number,
  make: string,
  model: string,
  optional: {
    color: string | null;
    stockNumber: string | null;
    row: string | null;
    availableDate: string | null;
    engine: string | null;
  },
) {
  return {
    source: CHASENCARS_YARD.source,
    vin,
    year,
    make: normalizeCanonicalMake(make),
    model,
    ...optional,
    imageUrl: null,
    locationCode: CHASENCARS_YARD.code,
    locationName: CHASENCARS_YARD.name,
    locationCity: CHASENCARS_YARD.city,
    state: "Oklahoma",
    stateAbbr: "OK",
    lat: CHASENCARS_YARD.lat,
    lng: CHASENCARS_YARD.lng,
    section: null,
    space: null,
    detailsUrl: CHASENCARS_CATALOG,
    partsUrl: null,
    pricesUrl: null,
    trim: null,
    transmission: null,
  };
}

// Same native MM/DD/YY arrival format as Aero's inline CRUSH report.
// Observed arrivals are 2025/2026. Future or invalid calendar dates stay null.
function chasencarsDate(value: string, updated: string): string | null {
  const match = /^(\d{2})\/(\d{2})\/(\d{2})$/.exec(value);
  const reference = /^(\d{2})\/(\d{2})\/(\d{2})$/.exec(updated);

  if (!match || !reference) return null;
  const arrived = calendarDate(2000 + Number(match[3]), Number(match[1]), Number(match[2]));

  const reported = calendarDate(
    2000 + Number(reference[3]),
    Number(reference[1]),
    Number(reference[2]),
  );

  return arrived && reported && arrived <= reported ? arrived : null;
}

const key = (record: ChaseRow) => JSON.stringify([record.year, record.make, record.model]);
const requiredText = (raw: string) => (/^0+$/.test(raw.trim()) ? null : optionalText(raw));

export function chaseSnapshot(catalog: ChaseCatalog, previousAcceptedCount: number | null) {
  const known = new Map<string, string>();

  for (const record of catalog.records) {
    const vin = inventoryVin(record.vin, record.year);

    if (vin) known.set(record.vin.trim().toUpperCase(), vin);
  }

  const groups = new Map<string, { required: Set<string>; stocks: Set<string> }>();

  for (const record of catalog.records) {
    const vin = known.get(record.vin.trim().toUpperCase());

    if (!vin) continue;

    const group = groups.get(vin) ?? {
      required: new Set<string>(),
      stocks: new Set<string>(),
    };

    group.required.add(key(record));
    const stock = optionalText(record.stock);

    if (stock) group.stocks.add(stock);
    groups.set(vin, group);
  }

  const stockOwners = new Map<string, Set<string>>();

  for (const [vin, group] of groups)
    for (const stock of group.stocks) {
      const owners = stockOwners.get(stock) ?? new Set<string>();
      owners.add(vin);
      stockOwners.set(stock, owners);
    }

  const conflicts = new Set<string>();

  for (const [vin, group] of groups) {
    if (
      group.required.size > 1 ||
      group.stocks.size > 1 ||
      [...group.stocks].some((stock) => (stockOwners.get(stock)?.size ?? 0) > 1)
    )
      conflicts.add(vin);
  }

  const vehicles = new Map<string, ReturnType<typeof vehicle>>();
  const observedVins = new Set<string>();
  const rejected: ChaseRow[] = [];

  const accounting = {
    recordsProcessed: catalog.records.length,
    recordsExcluded: 0,
    recordsRejected: 0,
    duplicateVehicles: 0,
  };

  for (const record of catalog.records) {
    const vin = inventoryVin(record.vin, record.year),
      observed = known.get(record.vin.trim().toUpperCase());

    const year = /^\d{4}$/.test(record.year) ? Number(record.year) : null;

    const make = requiredText(record.make),
      model = requiredText(record.model);

    if (
      !vin ||
      year === null ||
      year < 1886 ||
      year > 2100 ||
      !make ||
      !model ||
      (observed && conflicts.has(observed))
    ) {
      accounting.recordsRejected++;
      rejected.push(record);

      if (observed) observedVins.add(observed);
      continue;
    }

    const optional = {
      color: optionalText(record.color) ? normalizeCanonicalColor(record.color) : null,
      stockNumber: optionalText(record.stock),
      row: /^0+$/.test(record.row) ? null : optionalText(record.row),
      availableDate: chasencarsDate(record.arrived, catalog.updated),
      engine: optionalText(record.engine),
    };

    const existing = vehicles.get(vin);

    if (existing) {
      accounting.duplicateVehicles++;

      for (const field of ["color", "stockNumber", "row", "availableDate", "engine"] as const)
        if (existing[field] !== optional[field]) existing[field] = null;
      continue;
    }

    vehicles.set(vin, vehicle(vin, year, make, model, optional));
  }

  const errors: string[] = [];

  if (vehicles.size < CHASENCARS_MINIMUM_INVENTORY)
    errors.push(`Chase N Cars accepted ${vehicles.size}, below fixed source floor of 220`);

  if (accounting.recordsRejected / catalog.records.length > 0.1)
    errors.push("Chase N Cars rejection ratio exceeds 10%");

  if (accounting.duplicateVehicles / catalog.records.length > 0.25)
    errors.push("Chase N Cars duplicate ratio exceeds 25%");

  if (
    previousAcceptedCount !== null &&
    (!Number.isSafeInteger(previousAcceptedCount) ||
      previousAcceptedCount < 0 ||
      vehicles.size < Math.floor(previousAcceptedCount * 0.5))
  )
    errors.push("Chase N Cars inventory violates the previous-run 50% drift limit");

  if (
    vehicles.size + accounting.recordsRejected + accounting.duplicateVehicles !==
    catalog.records.length
  )
    errors.push("Chase N Cars whole-report accounting does not reconcile");

  return {
    vehicles: [...vehicles.values()],
    observedVins: [...observedVins].sort(),
    rejected,
    accounting,
    errors,
  };
}
