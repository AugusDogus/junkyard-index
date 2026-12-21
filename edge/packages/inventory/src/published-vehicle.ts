import { Schema } from "effect";
import { normalizeCanonicalMake } from "./canonical-make.ts";
import { ConsumerBrand } from "./consumer-brand.ts";
import { ConsumerModel } from "./consumer-model.ts";
import { VehicleEngine } from "./vehicle-engine.ts";
import { VehicleName } from "./vehicle-name.ts";
import { VehicleSpecs } from "./vehicle-specs.ts";
import { YardName } from "./yard-name.ts";

const optionalText = Schema.optionalKey(Schema.NullOr(Schema.String));
const optionalInt = Schema.optionalKey(Schema.NullOr(Schema.Int));
const optionalBool = Schema.optionalKey(Schema.NullOr(Schema.Boolean));

export const VinDecode = Schema.Struct({
  make: Schema.String,
  model: Schema.String,
  year: Schema.Int,
  trim: Schema.NullOr(Schema.String),
  series: optionalText,
  series2: optionalText,
  driveType: optionalText,
  electrificationLevel: optionalText,
  bodyClass: optionalText,
  displacementL: optionalText,
  engineCylinders: optionalInt,
  engineConfiguration: optionalText,
  fuelType: optionalText,
  turbo: optionalBool,
  transmissionStyle: optionalText,
  transmissionSpeeds: optionalInt,
});

type SourceVehicle = {
  vin: string;
  year: number;
  make: string;
  model: string;
  sourceMake?: string | null;
  sourceModel?: string | null;
  source: string;
  locationName: string;
  locationCity: string;
  detailsUrl: string | null;
  trim: string | null;
  engine: string | null;
  transmission?: string | null;
};

type PublicationContext = {
  indexVersion: number;
  storedSourceMake: string | null;
  decodes: ReadonlyMap<string, typeof VinDecode.Type | null>;
};

const yearCodes = "ABCDEFGHJKLMNPRSTVWXY123456789";

function pattern(vin: string, year: number): string | null {
  const normalized = vin.trim().toUpperCase();

  if (
    !Number.isInteger(year) ||
    year < 1981 ||
    year > 2100 ||
    !/^[A-HJ-NPR-Z0-9]{17}$/.test(normalized) ||
    normalized[9] !== yearCodes[(year - 1980) % 30]
  )
    return null;

  // Low-volume WMIs identify the manufacturer with positions 12 through 14.
  const manufacturer = normalized[2] === "9" ? normalized.slice(11, 14) : "";

  return `v2:${normalized.slice(0, 8)}${normalized.slice(9, 11)}${manufacturer}:${year}`;
}

function resolve(
  row: SourceVehicle,
  { indexVersion, storedSourceMake, decodes }: PublicationContext,
) {
  // Before schema 12 only rows previously visited by the VIN backfill use the cache.
  const canonical = indexVersion >= 12 || storedSourceMake !== null;
  const sourceMake = row.sourceMake ?? row.make;
  const sourceModel = row.sourceModel ?? row.model;
  const make = normalizeCanonicalMake(canonical ? sourceMake : row.make);

  const driveType: string | null = null;

  const normalized = {
    make,
    model: VehicleName.modelName(make, canonical ? sourceModel : row.model),
    sourceMake: canonical ? sourceMake : (row.sourceMake ?? null),
    sourceModel: canonical ? sourceModel : (row.sourceModel ?? null),
    trim: row.trim,
    engine: VehicleEngine.normalize(row.engine),
    transmission: row.transmission?.trim() || null,
    driveType,
    locationName: YardName.resolve({
      source: row.source,
      name: row.locationName,
      city: row.locationCity,
      inventoryUrl: row.detailsUrl,
    }),
  };

  const key = canonical ? pattern(row.vin, row.year) : null;
  const decode = key === null ? null : decodes.get(key);

  if (!decode || decode.year !== row.year) return normalized;

  const brand = ConsumerBrand.resolve(decode.make, decode.model, sourceMake);

  return {
    ...normalized,
    make: brand.make,
    model: ConsumerModel.resolve({
      ...decode,
      ...brand,
      sourceModel: sourceModel ? VehicleName.modelName(sourceMake, sourceModel) : sourceModel,
    }),
    trim: row.trim?.trim() || decode.trim,
    engine: normalized.engine ?? VehicleSpecs.formatDecodedEngine(decode),
    transmission: normalized.transmission ?? VehicleSpecs.formatDecodedTransmission(decode),
    driveType: VehicleSpecs.normalizeDrivetrain(decode.driveType),
  };
}

export const PublishedVehicle = { pattern, resolve } as const;
