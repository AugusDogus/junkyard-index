import { YardListingRow } from "@junkyard-index/inventory/yard-listing";
import { Effect, Schema, Struct } from "effect";
import { StoredYardContext, YardTaxon } from "../yard/stored-context.ts";
import { FilterLists } from "./filter-lists.ts";
import { RequestMatchFormat } from "../bounties/match-format.ts";
import { SNAPSHOTS } from "./objects.ts";
import { DirectorySitemaps, SiteDirectory } from "./site-directory.ts";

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
  /** Each part request's cars at every yard, by what it asks for, and what they were read from. */
  matches: Schema.optionalKey(
    Schema.Struct({
      revision: Schema.String,
      readAt: Schema.Finite,
      places: Schema.Record(Schema.String, objectKey),
      /** What was hidden when the cars were matched. */
      hidden: Schema.optionalKey(Schema.String),
    }),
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

const MINUTE_MS = 60_000;

/**
 * The sync runs every minute. One run is cut off after 15 minutes, and a release that changes the
 * snapshot format takes about as long, so an hour means several runs in a row have failed.
 */
export const SNAPSHOT_LATE_AFTER_MINUTES = 60;

export const snapshotMinutesSince = (at: number, now: number) =>
  Math.max(0, Math.floor((now - at) / MINUTE_MS));

export const isSnapshotStuckLate = (since: number, now: number) =>
  snapshotMinutesSince(since, now) >= SNAPSHOT_LATE_AFTER_MINUTES;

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
  indexKey: SNAPSHOTS + "index.json",
  /** Objects waiting to be deleted. No page reads it. */
  retiredKey: SNAPSHOTS + "retired.json",
  /**
   * The directory sitemaps, replaced in place. They are not in the index, because a version that
   * does not know them rewrites the index while a deploy is replacing it.
   */
  sitemapsKey: SNAPSHOTS + "sitemaps.json",
  /** What the paid filters offer, replaced in place for the same reason. */
  filtersKey: SNAPSHOTS + "filters.json",
  /** The count and newest cars of each part request, replaced in place for the same reason. */
  matchesKey: RequestMatchFormat.key,
  folder: (name: string) => SNAPSHOTS + name,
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
  decodeMatches: RequestMatchFormat.decode,
  decodeFilters: Schema.decodeUnknownEffect(Schema.fromJsonString(FilterLists)),
  decodeSitemaps: Schema.decodeUnknownEffect(Schema.fromJsonString(DirectorySitemaps)),
} as const;
