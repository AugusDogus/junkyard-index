import { createHash } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { YardListingRow } from "@junkyard-index/inventory/yard-listing";
import { Effect, Schema, Struct } from "effect";
import { StoredYardContext, YardTaxon } from "../yard/stored-context.ts";

/** Change the version with any change to what an object holds. The deploy fills the new prefix. */
const PREFIX = "yard-snapshots/v1/";

export class SnapshotUnavailable extends Schema.TaggedError<SnapshotUnavailable>()(
  "SnapshotUnavailable",
  { message: Schema.String },
) {}

const objectKey = Schema.NonEmptyString;

const SnapshotEntry = Schema.Struct({
  source: Schema.NonEmptyString,
  code: Schema.NonEmptyString,
  /** The publication clocks and count the cars were read at. */
  marker: Schema.String,
  hidden: Schema.Boolean,
  context: objectKey,
  /** Null when the yard's cars never matched its count, so the page has nothing safe to show. */
  cars: Schema.NullOr(objectKey),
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
  /** Objects no index names any more, and when that happened. */
  retired: Schema.Array(Schema.Struct({ key: objectKey, at: Schema.Finite })),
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

const digest = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 24);

/** Content that has not changed keeps its key. A retired key never comes back, so it is safe to delete. */
function versionedKey(folder: string, text: string, prior: string | null, now: number) {
  const hash = digest(text);

  return prior?.startsWith(PREFIX + folder + "/") && prior.endsWith(`-${hash}`)
    ? prior
    : `${PREFIX}${folder}/${now}-${hash}`;
}

export const YardSnapshotFormat = {
  indexKey: PREFIX + "index.json",
  versionedKey,
  carsFolder: (source: string, code: string) =>
    `cars/${encodeURIComponent(source)}/${encodeURIComponent(code)}`,
  encodeCars,
  decodeCars,
  decodeRows,
  decodeIndex: Schema.decodeUnknownEffect(Schema.fromJsonString(SnapshotIndex)),
  decodeContext: Schema.decodeUnknownEffect(Schema.fromJsonString(StoredYardContext)),
  decodeTaxonomy: Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(YardTaxon))),
  pack: (text: string) => Uint8Array.from(gzipSync(text)),
  unpack: (bytes: Uint8Array) =>
    Effect.try({
      try: () => gunzipSync(bytes).toString("utf8"),
      catch: () =>
        new SnapshotUnavailable({ message: "A yard snapshot object is not valid gzip." }),
    }),
} as const;
