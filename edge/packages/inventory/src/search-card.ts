import { Schema } from "effect";
import { IngestionSource } from "./source.ts";

const text = Schema.NullOr(Schema.String);
const date = Schema.String.check(Schema.makeFilter((value) => Number.isFinite(Date.parse(value))));

const Arrival = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("unknown") }),
  Schema.Struct({ kind: Schema.Literals(["yard", "seen"]), date }),
]);

export const SearchCard = Schema.Struct({
  objectID: Schema.String,
  source: IngestionSource,
  vin: Schema.String,
  year: Schema.Int,
  make: Schema.String,
  model: Schema.String,
  sourceModel: text,
  color: text,
  trim: text,
  transmission: text,
  engine: text,
  imageUrl: text,
  stockNumber: text,
  detailsUrl: text,
  locationCode: Schema.String,
  locationName: Schema.String,
  locationCity: Schema.String,
  stateAbbr: Schema.String,
  section: text,
  row: text,
  space: text,
  missingSinceAt: Schema.NullOr(Schema.Int),
  isMissing: Schema.Boolean,
  arrivalDate: Arrival,
  yardConfirmedAt: Schema.optionalKey(Schema.Int),
  _geoloc: Schema.Struct({ lat: Schema.Finite, lng: Schema.Finite }),
  _rankingInfo: Schema.optionalKey(
    Schema.Struct({
      geoDistance: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
      geoPrecision: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThan(0))),
    }),
  ),
});

export type SearchCard = typeof SearchCard.Type;

export function arrivalLabel(arrival: typeof Arrival.Type) {
  if (arrival.kind === "unknown") return "Date unknown";

  // Always format in UTC so Cloudflare Worker SSR and client browsers in any
  // local timezone produce identical text and avoid React hydration #418 errors.
  const day = new Date(arrival.date).toLocaleDateString("en-US", {
    timeZone: "UTC",
    month: "short",
    day: "numeric",
    year: "numeric",
  });

  return arrival.kind === "seen" ? `Seen ${day}` : day;
}
