import { inventoryVin } from "../inventory-vin.ts";
import { normalizeCanonicalMake } from "@junkyard-index/inventory/canonical-make";
import { normalizeCanonicalColor } from "../inventory-color.ts";
import { parseArmyCatalog, type ArmyRecord } from "./catalog.ts";
import { ARMY_INVENTORY_URL, ARMY_YARD } from "./yard.ts";

function missingDescription(value: string): boolean {
  return (
    /^(?:|other|unknown|none|null|na|0+)$/.test(value.toLowerCase().replace(/[\s/_.-]+/g, "")) ||
    !/[A-Z0-9]/i.test(value)
  );
}

function parseArmyStockNumber(raw: string): string | null {
  return /^(?!0+$)\d{1,30}$/.test(raw) ? raw : null;
}

function transformArmyRecord(record: ArmyRecord) {
  const vin = inventoryVin(record.vin, record.year);
  const year = /^\d{4}$/.test(record.year) ? Number(record.year) : NaN;
  const make = normalizeCanonicalMake(record.make);
  const model = record.model.trim();

  if (
    !vin ||
    !Number.isInteger(year) ||
    year < 1886 ||
    year > 2100 ||
    !/[A-Z]/i.test(make) ||
    missingDescription(make) ||
    missingDescription(model)
  )
    return { status: "incomplete" as const, vin };

  return {
    status: "available" as const,
    vehicle: {
      source: ARMY_YARD.source,
      vin,
      year,
      make,
      model,
      color: missingDescription(record.color) ? null : normalizeCanonicalColor(record.color),
      stockNumber: parseArmyStockNumber(record.stock),
      imageUrl: null,
      availableDate: null,
      locationCode: ARMY_YARD.code,
      locationName: ARMY_YARD.name,
      locationCity: ARMY_YARD.city,
      state: "Ohio",
      stateAbbr: "OH",
      lat: ARMY_YARD.lat,
      lng: ARMY_YARD.lng,
      section: null,
      row: null,
      space: null,
      detailsUrl: ARMY_INVENTORY_URL,
      partsUrl: null,
      pricesUrl: null,
      engine: null,
      trim: null,
      transmission: null,
    },
  };
}

export function armySnapshot(html: string) {
  const records = parseArmyCatalog(html);

  const vehicles = new Map<
    string,
    Extract<ReturnType<typeof transformArmyRecord>, { status: "available" }>["vehicle"]
  >();

  const observedVins = new Set<string>();
  const descriptions = new Map<string, string>();
  const stocks = new Map<string, string>();
  let rejected = 0;
  let duplicates = 0;

  for (const record of records) {
    const vin = inventoryVin(record.vin, record.year);

    if (vin !== null) {
      const description = JSON.stringify([
        record.year,
        record.make.toUpperCase(),
        record.model.toUpperCase(),
      ]);

      const previous = descriptions.get(vin);

      if (previous !== undefined && previous !== description)
        throw new Error("Army VIN " + vin + " has contradictory native year/make/model metadata");
      descriptions.set(vin, description);
    }

    const stock = parseArmyStockNumber(record.stock);

    if (stock !== null) {
      const identity = record.vin.toUpperCase();
      const previous = stocks.get(stock);

      if (previous !== undefined && previous !== identity)
        throw new Error("Army stock " + stock + " belongs to contradictory native identities");
      stocks.set(stock, identity);
    }

    const result = transformArmyRecord(record);

    if (result.status === "incomplete") {
      rejected++;

      if (result.vin !== null) observedVins.add(result.vin);
      continue;
    }

    const previous = vehicles.get(result.vehicle.vin);

    if (previous !== undefined) {
      if (JSON.stringify(previous) !== JSON.stringify(result.vehicle))
        throw new Error("Army VIN " + result.vehicle.vin + " has contradictory donor metadata");
      duplicates++;
    } else vehicles.set(result.vehicle.vin, result.vehicle);
  }

  if (vehicles.size === 0 || rejected / records.length > 0.1)
    throw new Error(
      "Army catalog quality failed: " +
        rejected +
        " rejected of " +
        records.length +
        " rows; retain the 10% rejection limit",
    );

  if (duplicates / records.length > 0.25)
    throw new Error(
      "Army catalog quality failed: " +
        duplicates +
        " duplicates of " +
        records.length +
        " rows; retain the 25% duplicate limit",
    );

  return {
    vehicles: [...vehicles.values()],
    observedVins: [...observedVins],
    yard: ARMY_YARD,
    accounting: { processed: records.length, rejected, duplicates },
  };
}
