import { gzipSync } from "node:zlib";
import type { IngestionSource } from "@junkyard-index/inventory/source";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import type { WeberbrothersDetailCacheMap } from "./contracts.ts";

const PACKED_PREFIX = "gzip:";

type PackedSourceContextPayload =
  | {
      readonly kind: "pullapart";
      readonly rows: readonly (readonly [
        string,
        string | null,
        string,
        string | null,
        string | null,
        string | null,
        string | null,
        string | null,
      ])[];
    }
  | {
      readonly kind: "upullrparts";
      readonly publishedDay: string | null;
      readonly rows: readonly (readonly [
        string,
        string,
        string | null,
        string | null,
        string,
        string | null,
        number | null,
      ])[];
    }
  | {
      readonly kind: "hollanderstores";
      readonly vinMakes: Readonly<Record<string, string>>;
    }
  | {
      readonly kind: "weberbrothers";
      readonly entries: WeberbrothersDetailCacheMap;
    }
  | {
      readonly kind: "urgiis";
      readonly censusSeeds: Readonly<Record<string, string>>;
    };

export function packContextData(payload: PackedSourceContextPayload): string {
  return PACKED_PREFIX + gzipSync(JSON.stringify(payload)).toString("base64");
}

const PullapartRow = Schema.Struct({
  vin: Schema.NonEmptyString,
  stockNumber: Schema.NullOr(Schema.String),
  locationCode: Schema.String,
  color: Schema.NullOr(Schema.String),
  imageUrl: Schema.NullOr(Schema.String),
  engine: Schema.NullOr(Schema.String),
  trim: Schema.NullOr(Schema.String),
  transmission: Schema.NullOr(Schema.String),
});

const UpullRPartsRow = Schema.Struct({
  vin: Schema.NonEmptyString,
  make: Schema.String,
  stockNumber: Schema.NullOr(Schema.String),
  imageUrl: Schema.NullOr(Schema.String),
  locationCode: Schema.String,
  availableDate: Schema.NullOr(Schema.String),
  missingSinceAt: Schema.NullOr(Schema.Number),
});

const PublishedAtRow = Schema.Struct({
  publishedAt: Schema.NullOr(Schema.Number),
});

const PullNSaveYardRow = Schema.Struct({
  source: Schema.String,
  code: Schema.NonEmptyString,
  name: Schema.String,
  operator: Schema.NullOr(Schema.String),
  address: Schema.NullOr(Schema.String),
  city: Schema.String,
  state: Schema.String,
  postalCode: Schema.NullOr(Schema.String),
  lat: Schema.NullOr(Schema.Number),
  lng: Schema.NullOr(Schema.Number),
  websiteUrl: Schema.NullOr(Schema.String),
  phone: Schema.NullOr(Schema.String),
  email: Schema.NullOr(Schema.String),
});

const HollanderVinMakeRow = Schema.Struct({
  vin: Schema.NonEmptyString,
  make: Schema.NonEmptyString,
});

export const METERED_KERNEL_SOURCES: ReadonlySet<IngestionSource> = new Set<IngestionSource>([
  "upullrparts",
  "six03",
  "citymotors",
  "allied",
  "urgiis",
]);

/** Loads live Postgres crawl context for sources that previously read frozen
 * Turso or Upstash caches (`pullapart`, `upullrparts`, `pullnsave`,
 * `hollanderstores`). Returns undefined for sources that need no DB context. */
export const loadSourceCrawlContextData = Effect.fnUntraced(function* (source: IngestionSource) {
  const sql = yield* SqlClient.SqlClient;

  if (source === "pullapart") {
    const raw = yield* sql`SELECT
      vin,
      stock_number AS "stockNumber",
      location_code AS "locationCode",
      color,
      image_url AS "imageUrl",
      engine,
      trim,
      transmission
      FROM inventory.vehicle
      WHERE source = 'pullapart'`;

    const rows = yield* Schema.decodeUnknownEffect(Schema.Array(PullapartRow))(raw);

    return packContextData({
      kind: "pullapart",
      rows: rows.map((row) => [
        row.vin,
        row.stockNumber,
        row.locationCode,
        row.color,
        row.imageUrl,
        row.engine,
        row.trim,
        row.transmission,
      ]),
    });
  }

  if (source === "upullrparts") {
    const rawVehicles = yield* sql`SELECT
      vin,
      make,
      stock_number AS "stockNumber",
      image_url AS "imageUrl",
      location_code AS "locationCode",
      available_date AS "availableDate",
      missing_since_at::float8 AS "missingSinceAt"
      FROM inventory.vehicle
      WHERE source = 'upullrparts'`;

    const vehicles = yield* Schema.decodeUnknownEffect(Schema.Array(UpullRPartsRow))(rawVehicles);

    const rawPublished = yield* sql`SELECT
      COALESCE(
        (SELECT MAX(committed_at)::float8 FROM inventory.crawl_publication WHERE source = 'upullrparts' AND committed_at IS NOT NULL),
        (SELECT published_at::float8 FROM inventory.source_census_baseline WHERE source = 'upullrparts')
      ) AS "publishedAt"`;

    const published = yield* Schema.decodeUnknownEffect(Schema.Array(PublishedAtRow))(rawPublished);
    const publishedAtMs = published[0]?.publishedAt ?? null;

    const publishedDay =
      publishedAtMs !== null && Number.isFinite(publishedAtMs)
        ? new Date(publishedAtMs).toISOString().slice(0, 10)
        : null;

    return packContextData({
      kind: "upullrparts",
      publishedDay,
      rows: vehicles.map((row) => [
        row.vin,
        row.make,
        row.stockNumber,
        row.imageUrl,
        row.locationCode,
        row.availableDate,
        row.missingSinceAt,
      ]),
    });
  }

  if (source === "pullnsave") {
    const rawYards = yield* sql`SELECT
      source,
      code,
      name,
      operator,
      address,
      city,
      state,
      postal_code AS "postalCode",
      lat,
      lng,
      website_url AS "websiteUrl",
      phone,
      email
      FROM inventory.yard
      WHERE source = 'pullnsave'`;

    const yards = yield* Schema.decodeUnknownEffect(Schema.Array(PullNSaveYardRow))(rawYards);

    return {
      kind: "pullnsave",
      yards,
    } as const;
  }

  if (source === "hollanderstores") {
    const rawMakes = yield* sql`SELECT
      vin,
      make
      FROM inventory.vehicle
      WHERE source = 'hollanderstores'`;

    const rows = yield* Schema.decodeUnknownEffect(Schema.Array(HollanderVinMakeRow))(rawMakes);
    const vinMakes: Record<string, string> = {};

    for (const row of rows) {
      vinMakes[row.vin] = row.make;
    }

    return packContextData({
      kind: "hollanderstores",
      vinMakes,
    });
  }

  return undefined;
});
