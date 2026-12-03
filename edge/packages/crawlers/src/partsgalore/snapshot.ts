import { normalizeCanonicalMake } from "@junkyard-index/inventory/canonical-make";
import { normalizeCanonicalColor } from "../inventory-color.ts";
import { inventoryVin } from "../inventory-vin.ts";
import { parsePartsGaloreCatalog } from "./catalog.ts";
import { PARTSGALORE_YARD } from "./yard.ts";

function availableDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(value + "T00:00:00.000Z");

  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
    ? date.toISOString()
    : null;
}

export function partsGaloreSnapshot(html: string) {
  const records = parsePartsGaloreCatalog(html);
  const yard = PARTSGALORE_YARD;
  const seen = new Set<string>();
  const observedVins = new Set<string>();
  const projected = [];
  let rejected = 0;
  let duplicates = 0;

  for (const record of records) {
    const vin = record?.vin.trim().toUpperCase();
    const year = record && /^\d{4}$/.test(record.year) ? Number(record.year) : 0;

    if (!record || !vin || !year || !record.make.trim() || !record.model.trim()) {
      rejected++;
      const observed = record && inventoryVin(record.vin, record.year);

      if (observed) observedVins.add(observed);
      continue;
    }

    if (seen.has(vin)) {
      duplicates++;
      continue;
    }

    seen.add(vin);
    projected.push({
      source: yard.source,
      vin,
      year,
      make: normalizeCanonicalMake(record.make),
      model: record.model.trim(),
      color: normalizeCanonicalColor(record.color),
      stockNumber: record.stockNumber.trim() || null,
      imageUrl: null,
      availableDate: availableDate(record.yardDate),
      locationCode: yard.code,
      locationName: yard.name,
      locationCity: yard.city,
      state: "Michigan",
      stateAbbr: yard.state,
      lat: yard.lat,
      lng: yard.lng,
      section: null,
      row: record.row.trim() || null,
      space: null,
      detailsUrl: null,
      partsUrl: null,
      pricesUrl: "https://parts-galore.com/parts-price-list/",
      engine: null,
      trim: null,
      transmission: null,
    });
  }

  if (!projected.length) throw new Error("Parts Galore has no usable inventory rows.");

  return {
    yard,
    vehicles: projected,
    observedVins: [...observedVins],
    accounting: { processed: records.length, rejected, duplicates },
  };
}
