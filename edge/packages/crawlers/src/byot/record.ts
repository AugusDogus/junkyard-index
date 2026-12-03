import { Option, Schema } from "effect";
import { normalizeCanonicalMake } from "@junkyard-index/inventory/canonical-make";
import { inventoryVinWithCheckDigit } from "../inventory-vin-check-digit.ts";
import type { ByotYard } from "./yard.ts";

const nonempty = Schema.String.check(Schema.makeFilter((value) => value.trim().length > 0));
const optionalText = Schema.optionalKey(Schema.NullOr(Schema.String));

const ByotRecordSchema = Schema.Struct({
  VehicleRno: Schema.Int.check(Schema.isGreaterThan(0)),
  StockId: nonempty,
  VIN: nonempty,
  Year: Schema.Int.check(
    Schema.isBetween({ minimum: 1886, maximum: new Date().getUTCFullYear() + 1 }),
  ),
  Make: nonempty,
  Model: nonempty,
  Color: optionalText,
  Reference: optionalText,
  YardDtTm: optionalText,
  YardRow: Schema.optionalKey(Schema.NullOr(Schema.Union([Schema.String, Schema.Finite]))),
  images: Schema.optionalKey(
    Schema.NullOr(Schema.Array(Schema.String).check(Schema.isMaxLength(20))),
  ),
});

type ByotRecord = typeof ByotRecordSchema.Type;

type AvailableRecord = Omit<ByotRecord, "images"> & { images: readonly string[] };

const parseRecord = Schema.decodeUnknownOption(ByotRecordSchema);

export function byotRecord(raw: Schema.Json, yard: ByotYard): AvailableRecord | null {
  const parsed = parseRecord(raw);

  if (Option.isNone(parsed)) return null;

  const record = parsed.value;
  const vin = inventoryVinWithCheckDigit(record.VIN, String(record.Year));
  const stock = record.StockId.trim();

  if (
    !vin ||
    !stock.startsWith(yard.stockPrefix) ||
    !/^\d+$/.test(stock.slice(yard.stockPrefix.length))
  )
    return null;

  return {
    ...record,
    StockId: stock,
    VIN: vin,
    Make: record.Make.trim(),
    Model: record.Model.trim(),
    images: record.images ?? [],
  };
}

export function transformByotRecord(record: AvailableRecord, yard: ByotYard) {
  const date =
    record.YardDtTm && Number.isFinite(Date.parse(record.YardDtTm))
      ? new Date(record.YardDtTm).toISOString()
      : null;

  const image =
    record.images.find((url) =>
      url.startsWith("https://storage.googleapis.com/byotautoparts.appspot.com/yard_inventory/"),
    ) ?? null;

  return {
    vin: record.VIN,
    source: "byot" as const,
    year: record.Year,
    make: normalizeCanonicalMake(record.Make),
    model: record.Model,
    color: record.Color?.trim() || null,
    stockNumber: record.StockId,
    imageUrl: image,
    availableDate: date,
    locationCode: yard.code,
    locationName: yard.name,
    locationCity: yard.city,
    state: yard.stateName,
    stateAbbr: yard.state,
    lat: yard.lat,
    lng: yard.lng,
    section: null,
    row: record.YardRow === undefined || record.YardRow === null ? null : String(record.YardRow),
    space: null,
    detailsUrl: yard.inventoryUrl,
    partsUrl: null,
    pricesUrl: null,
    engine: record.Reference?.trim() || null,
    trim: null,
    transmission: null,
  };
}
