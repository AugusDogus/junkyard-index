import { IngestionSource } from "@junkyard-index/inventory/source";
import { Schema } from "effect";

const date = Schema.String.check(Schema.makeFilter((value) => Number.isFinite(Date.parse(value))));

const arrival = Schema.Union([
  Schema.Struct({ kind: Schema.Literals(["seen", "yard"]), date }),
  Schema.Struct({ kind: Schema.Literal("unknown") }),
]);

const nullable = Schema.NullOr(Schema.String);

const shared = {
  year: Schema.Int,
  make: Schema.String,
  model: Schema.String,
  vin: Schema.String,
  source: IngestionSource,
  locationCode: Schema.String,
  locationName: Schema.String,
  locationCity: Schema.String,
  state: Schema.String,
  stateAbbr: Schema.String,
  arrivalDate: arrival,
  imageUrl: nullable,
  detailsUrl: nullable,
};

// The projector always supplies a locationCity, including the empty string.
export const AlertCard = Schema.Struct({
  ...shared,
  objectID: Schema.String,
  _geoloc: Schema.Struct({ lat: Schema.Finite, lng: Schema.Finite }),
  color: nullable,
  stockNumber: nullable,
  section: nullable,
  row: nullable,
  space: nullable,
  partsUrl: nullable,
  pricesUrl: nullable,
  engine: nullable,
  trim: nullable,
  transmission: nullable,
  sourceModel: nullable,
  isMissing: Schema.Boolean,
  missingRunCount: Schema.Int,
  missingSinceAt: Schema.NullOr(Schema.Int),
});

const optional = Schema.optionalKey(Schema.String);

export const AlertPreview = Schema.Struct({
  ...shared,
  id: Schema.String,
  lat: Schema.Finite,
  lng: Schema.Finite,
  distance: Schema.NullOr(Schema.Finite),
  color: Schema.String,
  stockNumber: Schema.String,
  section: Schema.String,
  row: Schema.String,
  space: Schema.String,
  partsUrl: Schema.String,
  pricesUrl: Schema.String,
  engine: optional,
  trim: optional,
  transmission: optional,
  sourceModel: optional,
  isMissing: Schema.optionalKey(Schema.Boolean),
  missingRunCount: Schema.optionalKey(Schema.Int),
  missingSinceAt: optional,
  yardConfirmedAt: Schema.optionalKey(Schema.Int),
});

export const previewLimit = 10;

export function alertEligible(card: typeof AlertCard.Type) {
  return !card.isMissing && card.missingSinceAt === null && card.missingRunCount === 0;
}

type PreviewDetails = {
  engine?: string;
  trim?: string;
  transmission?: string;
  sourceModel?: string;
  missingSinceAt?: string;
};

export function alertPreview(
  card: typeof AlertCard.Type,
  yardConfirmedAt?: number,
): typeof AlertPreview.Type {
  const { lat, lng } = card._geoloc;
  const valid = Math.abs(lat) <= 90 && Math.abs(lng) <= 180;

  const details: PreviewDetails = {};

  if (card.engine !== null) details.engine = card.engine;

  if (card.trim !== null) details.trim = card.trim;

  if (card.transmission !== null) details.transmission = card.transmission;

  if (card.sourceModel !== null) details.sourceModel = card.sourceModel;

  if (card.missingSinceAt !== null)
    details.missingSinceAt = new Date(card.missingSinceAt * 1000).toISOString();

  return {
    id: card.objectID,
    vin: card.vin,
    year: card.year,
    make: card.make,
    model: card.model,
    color: card.color ?? "",
    stockNumber: card.stockNumber ?? "",
    arrivalDate: card.arrivalDate,
    source: card.source,
    locationCode: card.locationCode,
    locationName: card.locationName,
    locationCity: card.locationCity,
    state: card.state,
    stateAbbr: card.stateAbbr,
    lat: valid ? lat : 0,
    lng: valid ? lng : 0,
    distance: null,
    section: card.section ?? "",
    row: card.row ?? "",
    space: card.space ?? "",
    imageUrl: card.imageUrl,
    detailsUrl: card.detailsUrl?.trim() || null,
    partsUrl: card.partsUrl ?? "",
    pricesUrl: card.pricesUrl ?? "",
    ...details,
    isMissing: card.isMissing,
    missingRunCount: card.missingRunCount,
    ...(yardConfirmedAt !== undefined ? { yardConfirmedAt } : undefined),
  };
}
