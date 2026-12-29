import { YardListingRow } from "@junkyard-index/inventory/yard-listing";
import { Effect, Schema, Struct } from "effect";
import { StoredYardContext, YardTaxon } from "../yard/stored-context.ts";

/** Change the version with any change to what an object holds. The deploy fills the new prefix. */
const PREFIX = "yard-snapshots/v1/";

const objectKey = Schema.NonEmptyString;

const SnapshotEntry = Schema.Struct({
  source: Schema.NonEmptyString,
  code: Schema.NonEmptyString,
  /** The publication clocks and count the cars were read at. */
  marker: Schema.String,
  hidden: Schema.Boolean,
  /** Null while no whole version of this yard has been stored, so its page answers 503. */
  content: Schema.NullOr(Schema.Struct({ context: objectKey, cars: objectKey })),
});

/** The only object that is ever replaced. Everything it names is immutable. */
export const SnapshotIndex = Schema.Struct({
  /** Identifies the directory publication this index was read from. */
  revision: Schema.String,
  /** When that publication committed. */
  committedAt: Schema.Finite,
  taxonomy: objectKey,
  /** By yard path. */
  yards: Schema.Record(Schema.String, SnapshotEntry),
  /** Every former yard path with a live yard, and that yard's path now. */
  redirects: Schema.Record(Schema.String, Schema.String),
  /** Yards still showing an older version, and the commit time of the first one they missed. */
  stuck: Schema.Array(Schema.Struct({ path: Schema.String, since: Schema.Finite })),
  syncedAt: Schema.Finite,
});

export type SnapshotIndex = typeof SnapshotIndex.Type;

export const listingFields = Struct.keys(YardListingRow.fields);

/** One yard's live cars, and NHTSA's body class for each VIN that has one. */
interface YardCars {
  readonly rows: readonly (typeof YardListingRow.Type)[];
  readonly bodyClasses: ReadonlyMap<string, string>;
}

const StoredCars = Schema.Struct({
  fields: Schema.Array(Schema.String),
  rows: Schema.Array(Schema.Array(Schema.Json)),
  bodyClasses: Schema.Record(Schema.String, Schema.String),
});

const decodeStoredCars = Schema.decodeUnknownEffect(Schema.fromJsonString(StoredCars));
const decodeListing = Schema.decodeUnknownEffect(Schema.Array(YardListingRow));

const decodeRows = (fields: readonly string[], rows: readonly (readonly unknown[])[]) =>
  decodeListing(
    rows.map((row) => Object.fromEntries(fields.map((field, index) => [field, row[index]]))),
  );

// Each car is a tuple, so a yard of 12,000 cars does not repeat 19 names per car.
function encodeCars(cars: YardCars) {
  return JSON.stringify({
    fields: listingFields,
    rows: cars.rows.map((row) => listingFields.map((field) => row[field])),
    bodyClasses: Object.fromEntries(cars.bodyClasses),
  });
}

const decodeCars = Effect.fnUntraced(function* (text: string) {
  const { fields, rows, bodyClasses } = yield* decodeStoredCars(text);

  const cars: YardCars = {
    rows: yield* decodeRows(fields, rows),
    bodyClasses: new Map(Object.entries(bodyClasses)),
  };

  return cars;
});

export const YardSnapshotFormat = {
  indexKey: PREFIX + "index.json",
  /** Objects waiting to be deleted. No page reads it. */
  retiredKey: PREFIX + "retired.json",
  folder: (name: string) => PREFIX + name,
  carsFolder: (source: string, code: string) =>
    `cars/${encodeURIComponent(source)}/${encodeURIComponent(code)}`,
  encodeCars,
  decodeCars,
  decodeRows,
  decodeIndex: Schema.decodeUnknownEffect(Schema.fromJsonString(SnapshotIndex)),
  decodeContext: Schema.decodeUnknownEffect(Schema.fromJsonString(StoredYardContext)),
  decodeTaxonomy: Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(YardTaxon))),
} as const;
