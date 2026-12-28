import { Schema } from "effect";
import { normalizeCanonicalMake } from "./canonical-make.ts";
import { MakeAliases } from "./make-aliases.ts";
import { buildAdvancedSearchTokens } from "./search-tokens.ts";
import { IngestionSource } from "./source.ts";
import { VehicleEngine } from "./vehicle-engine.ts";
import { VehicleKey } from "./vehicle-key.ts";
import { VehicleName } from "./vehicle-name.ts";
import { VehicleSpecs } from "./vehicle-specs.ts";
import { VinTokens } from "./vin-tokens.ts";
import { YardName } from "./yard-name.ts";
import { YardService } from "./yard-service.ts";

const text = Schema.NullOr(Schema.String);
const time = Schema.NullOr(Schema.Int);

export const Vehicle = Schema.Struct({
  vin: Schema.String,
  source: IngestionSource,
  year: Schema.Int,
  make: Schema.String,
  model: Schema.String,
  source_make: text,
  source_model: text,
  color: text,
  stock_number: text,
  image_url: text,
  available_date: text,
  location_code: Schema.String,
  location_name: Schema.String,
  location_city: Schema.String,
  state: Schema.String,
  state_abbr: Schema.String,
  lat: Schema.Finite,
  lng: Schema.Finite,
  section: text,
  row: text,
  space: text,
  details_url: text,
  parts_url: text,
  prices_url: text,
  engine: text,
  trim: text,
  transmission: text,
  drive_type: Schema.optionalKey(text),
  first_seen_at: Schema.Int,
  last_seen_at: Schema.optionalKey(Schema.Int),
  first_sighting: Schema.Literals(["arrival", "yard_backfill"]),
  missing_since_at: time,
  missing_run_count: time,
  observed_arrival_at: time,
});

export const Yard = Schema.Struct({
  source: IngestionSource,
  code: Schema.String,
  name: Schema.String,
  city: Schema.String,
  operator: text,
});

type ArrivalDate = { kind: "yard" | "seen"; date: string } | { kind: "unknown" };

function arrivalOf(row: typeof Vehicle.Type): ArrivalDate {
  if (row.available_date && Number.isFinite(Date.parse(row.available_date)))
    return { kind: "yard", date: row.available_date };

  if (row.observed_arrival_at !== null) {
    const observed = new Date(row.observed_arrival_at);

    if (Number.isFinite(observed.getTime())) return { kind: "seen", date: observed.toISOString() };
  }

  return { kind: "unknown" };
}

export function projectVehicle(row: typeof Vehicle.Type, yard: typeof Yard.Type | undefined) {
  const make = normalizeCanonicalMake(row.make);
  const model = VehicleName.modelName(make, row.model);
  const aliases = MakeAliases.aliases(make, row.source_make);
  const arrival = arrivalOf(row);
  const service = YardService.resolve(row.source, row.location_code);

  const engine = VehicleEngine.normalize(row.engine);
  const drivetrain = VehicleSpecs.normalizeDrivetrain(row.drive_type);
  const transmissionKind = VehicleSpecs.normalizeTransmissionKind(row.transmission);
  const engineSpecs = VehicleSpecs.normalizeEngineSpecs({ engine });
  const trimLower = VehicleSpecs.normalizeTrim(row.trim);
  const displayVin = VehicleKey.displayVin(row.vin);

  return {
    objectID: row.vin,
    vin: displayVin ?? "",
    vinPrefixes: displayVin === null ? [] : VinTokens.toSearchPrefixes(displayVin),
    vinPositionTokens: displayVin === null ? [] : VinTokens.toIndexTokens(displayVin),
    drivetrain,
    transmissionKind,
    engineSpecs,
    trimLower,
    searchTokens: [
      ...buildAdvancedSearchTokens([
        make,
        model,
        row.source_model,
        row.source_make,
        row.trim,
        row.year,
        row.color,
        displayVin,
      ]),
      ...new Set(aliases.map(MakeAliases.token)),
    ],
    source: row.source,
    year: row.year,
    make,
    makeAliases: aliases,
    model,
    sourceMake: row.source_make,
    sourceModel: row.source_model,
    color: row.color,
    stockNumber: row.stock_number,
    imageUrl: row.image_url,
    availableDate: row.available_date,
    arrivalDate: arrival,
    arrivalDateKnown: arrival.kind === "unknown" ? 0 : 1,
    availableDateTs: arrival.kind === "unknown" ? 0 : Math.floor(Date.parse(arrival.date) / 1000),
    locationCode: row.location_code,
    locationName: YardName.resolve({
      source: row.source,
      name: yard?.name ?? row.location_name,
      city: yard?.city ?? row.location_city,
      operator: yard?.operator ?? null,
      inventoryUrl: row.details_url,
    }),
    locationCity: row.location_city,
    state: row.state,
    stateAbbr: row.state_abbr,
    section: row.section,
    row: row.row,
    space: row.space,
    detailsUrl: row.details_url,
    partsUrl: row.parts_url,
    pricesUrl: row.prices_url,
    engine,
    trim: row.trim,
    transmission: row.transmission,
    firstSeenAt: Math.floor(row.first_seen_at / 1000),
    isMissing: row.missing_since_at !== null,
    missingSinceAt: row.missing_since_at === null ? null : Math.floor(row.missing_since_at / 1000),
    missingRunCount: row.missing_run_count ?? 0,
    _geoloc: { lat: row.lat, lng: row.lng },
    firstSighting: row.first_sighting,
    yardServiceType: service.kind,
    yardTypes: YardService.types(service),
  };
}
