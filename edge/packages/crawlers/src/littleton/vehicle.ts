import { Schema } from "effect";
import { normalizeCanonicalMake } from "@junkyard-index/inventory/canonical-make";
import { vinplusOptionalText, type VinplusRecord } from "../vinplus/protocol.ts";
import { vinplusPublicDate } from "../vinplus/date.ts";
import { normalizeCanonicalColor } from "../inventory-color.ts";
import { inventoryVin } from "../inventory-vin.ts";
import { LITTLETON_INVENTORY_URL, LITTLETON_YARD } from "./yard.ts";

function sourceDate(value: Schema.Json | undefined) {
  return Schema.is(Schema.String)(value) &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?$/.test(value)
    ? (vinplusPublicDate(value)?.day ?? null)
    : null;
}

export function littletonRecordIdentity(record: VinplusRecord) {
  return {
    stock: record.stock,
    year: record.year,
    vin: Schema.is(Schema.String)(record.vin) ? record.vin.trim().toUpperCase() : "",
    make: vinplusOptionalText(record.make),
    model: vinplusOptionalText(record.model),
    color: vinplusOptionalText(record.color),
    row: vinplusOptionalText(record.vehicleRow),
    date: sourceDate(record.dateAdded),
  };
}

export function transformLittletonRecord(native: ReturnType<typeof littletonRecordIdentity>) {
  const vin = inventoryVin(native.vin, String(native.year));
  const make = normalizeCanonicalMake(native.make ?? "");

  if (!vin || !native.make || !native.model || /^(?:other|unknown)$/i.test(make))
    return { status: "incomplete" as const, vin };

  return {
    status: "available" as const,
    vehicle: {
      source: LITTLETON_YARD.source,
      vin,
      year: native.year,
      make,
      model: native.model,
      color:
        native.color && !/^burn(?:t|ed)$/i.test(native.color)
          ? normalizeCanonicalColor(native.color)
          : null,
      stockNumber: native.stock,
      imageUrl: null,
      availableDate: native.date,
      locationCode: LITTLETON_YARD.code,
      locationName: LITTLETON_YARD.name,
      locationCity: LITTLETON_YARD.city,
      state: "Colorado",
      stateAbbr: "CO",
      lat: LITTLETON_YARD.lat,
      lng: LITTLETON_YARD.lng,
      row: native.row,
      section: null,
      space: null,
      detailsUrl: LITTLETON_INVENTORY_URL,
      partsUrl: null,
      pricesUrl: null,
      engine: null,
      trim: null,
      transmission: null,
    },
  };
}
