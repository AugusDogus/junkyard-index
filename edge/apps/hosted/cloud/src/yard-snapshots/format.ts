import { YardListingRow } from "@junkyard-index/inventory/yard-listing";
import { Effect, Schema, Struct } from "effect";
import { StoredYardContext, YardTaxon } from "../yard/stored-context.ts";
import { FilterLists } from "./filter-lists.ts";
import { DirectorySitemaps, SiteDirectory } from "./site-directory.ts";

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

/** Everything it names is immutable. */
export const SnapshotIndex = Schema.Struct({
  /** Identifies the directory publication this index was read from. */
  revision: Schema.String,
  /** When that publication committed. */
  committedAt: Schema.Finite,
  taxonomy: objectKey,
  /** Absent only from an index written by a version before site-wide pages read snapshots. */
  directory: Schema.optionalKey(objectKey),
  /** Each yard's cars by make and model, which name the makes and models of the whole site. */
  counts: Schema.optionalKey(objectKey),
  /** The makes, colors and states of each yard, and the sources hidden when the lists were made. */
  filters: Schema.optionalKey(
    Schema.Struct({ values: objectKey, hiddenSources: Schema.Array(Schema.String) }),
  ),
  /**
   * The etag of the `sitemaps.json` this version replaces, or null when it already was right. The
   * file is written after the index, so while it still has that etag, the write never happened.
   */
  sitemapsReplaced: Schema.optionalKey(Schema.NullOr(Schema.String)),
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
export interface YardCars {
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

/** Cars turned into objects at once. A large yard is 12,000. */
const CHUNK = 500;

const PackedCars = Schema.Struct({
  fields: Schema.Array(Schema.String),
  rows: Schema.Array(Schema.Unknown),
  bodyClasses: Schema.Record(Schema.String, Schema.String),
});

const decodePackedCars = Schema.decodeUnknownEffect(Schema.fromJsonString(PackedCars));
const decodeTuples = Schema.decodeUnknownEffect(Schema.Array(Schema.Array(Schema.Json)));

interface PackedCar {
  readonly fields: readonly string[];
  readonly row: string;
}

/** A yard's cars for a job that reads every yard, and so must not hold a whole one as objects. */
const openCars = Effect.fnUntraced(function* (text: string) {
  const { fields, rows, bodyClasses } = yield* decodePackedCars(text);

  return {
    each: Effect.fnUntraced(function* (
      visit: (row: YardCars["rows"][number], index: number) => void,
    ) {
      for (let start = 0; start < rows.length; start += CHUNK) {
        const tuples = yield* decodeTuples(rows.slice(start, start + CHUNK));

        for (const [offset, row] of (yield* decodeRows(fields, tuples)).entries())
          visit(row, start + offset);
      }
    }),
    /** One car as text, a fraction of its size as an object. */
    pack: (index: number): PackedCar => ({ fields, row: JSON.stringify(rows[index]) }),
    bodyClassOf: (vin: string) => bodyClasses[vin] ?? null,
  };
});

const decodeTuple = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Schema.Json)));

const unpackCar = Effect.fnUntraced(function* ({ fields, row }: PackedCar) {
  return yield* decodeRows(fields, [yield* decodeTuple(row)]);
});

export type OpenCars = Effect.Success<ReturnType<typeof openCars>>;

export const YardSnapshotFormat = {
  indexKey: PREFIX + "index.json",
  /** Objects waiting to be deleted. No page reads it. */
  retiredKey: PREFIX + "retired.json",
  /**
   * The directory sitemaps, replaced in place. They are not in the index, because a version that
   * does not know them rewrites the index while a deploy is replacing it.
   */
  sitemapsKey: PREFIX + "sitemaps.json",
  /** What the paid filters offer, replaced in place for the same reason. */
  filtersKey: PREFIX + "filters.json",
  folder: (name: string) => PREFIX + name,
  carsFolder: (source: string, code: string) =>
    `cars/${encodeURIComponent(source)}/${encodeURIComponent(code)}`,
  encodeCars,
  decodeCars,
  openCars,
  unpackCar,
  decodeRows,
  decodeIndex: Schema.decodeUnknownEffect(Schema.fromJsonString(SnapshotIndex)),
  decodeContext: Schema.decodeUnknownEffect(Schema.fromJsonString(StoredYardContext)),
  decodeTaxonomy: Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(YardTaxon))),
  decodeDirectory: Schema.decodeUnknownEffect(Schema.fromJsonString(SiteDirectory)),
  decodeFilters: Schema.decodeUnknownEffect(Schema.fromJsonString(FilterLists)),
  decodeSitemaps: Schema.decodeUnknownEffect(Schema.fromJsonString(DirectorySitemaps)),
} as const;
