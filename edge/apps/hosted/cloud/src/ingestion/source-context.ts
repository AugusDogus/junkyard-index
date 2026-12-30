import { createGzip, gzipSync } from "node:zlib";
import type { IngestionSource } from "@junkyard-index/inventory/source";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import type { WeberbrothersDetailCacheMap } from "./contracts.ts";

const PACKED_PREFIX = "gzip:";
const SOURCE_CONTEXT_PAGE_SIZE = 5_000;
const GZIP_WRITE_BUFFER_CHARS = 32_768;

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

export interface StreamingGzipPacker {
  readonly write: (chunk: string) => void;
  readonly finish: () => Effect.Effect<string, Error>;
  readonly finishBytes: () => Effect.Effect<Uint8Array, Error>;
}

/** Incrementally gzips JSON fragments into either raw gzip bytes (`finishBytes`)
 * or a `gzip:<base64>` wire string (`finish`) so large Postgres crawl contexts
 * and prior-run snapshots (`hollanderstores` ~84k rows, `pullapart` ~43k rows)
 * never materialize full row arrays, decoded clones, and multi-MiB JSON strings
 * concurrently inside the 128 MiB Cloudflare Worker isolate. */
export function createStreamingGzipPacker(): StreamingGzipPacker {
  const gzip = createGzip();
  const compressedChunks: Buffer[] = [];
  let streamError: Error | null = null;
  let pending = "";

  gzip.on("data", (chunk: Buffer) => {
    compressedChunks.push(chunk);
  });

  gzip.on("error", (cause: unknown) => {
    streamError = cause instanceof Error ? cause : new Error(String(cause));
  });

  const flushPending = () => {
    if (pending.length === 0) return;

    gzip.write(pending, "utf8");
    pending = "";
  };

  const finishBuffer = () =>
    Effect.callback<Buffer, Error>((resume) => {
      if (streamError !== null) {
        resume(Effect.fail(streamError));

        return;
      }

      const onEnd = () => {
        if (streamError !== null) {
          resume(Effect.fail(streamError));

          return;
        }

        resume(Effect.succeed(Buffer.concat(compressedChunks)));
      };

      const onError = (cause: unknown) => {
        resume(Effect.fail(cause instanceof Error ? cause : new Error(String(cause))));
      };

      gzip.once("end", onEnd);
      gzip.once("error", onError);
      flushPending();
      gzip.end();
    });

  return {
    write(chunk: string) {
      pending += chunk;

      if (pending.length >= GZIP_WRITE_BUFFER_CHARS) {
        flushPending();
      }
    },
    finish() {
      return finishBuffer().pipe(Effect.map((buf) => PACKED_PREFIX + buf.toString("base64")));
    },
    finishBytes() {
      return finishBuffer().pipe(
        Effect.map((buf) => new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)),
      );
    },
  };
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

const isPullapartRow = Schema.is(PullapartRow);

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
  locationCode: Schema.String,
});

const isHollanderVinMakeRow = Schema.is(HollanderVinMakeRow);

export const METERED_KERNEL_SOURCES: ReadonlySet<IngestionSource> = new Set<IngestionSource>([
  "upullrparts",
  "six03",
  "citymotors",
  "allied",
  "urgiis",
]);

/** Loads live Postgres crawl context for sources that previously read frozen
 * Turso or Upstash caches (`pullapart`, `upullrparts`, `pullnsave`,
 * `hollanderstores`). Large sources (`pullapart`, `hollanderstores`) stream
 * keyset-paginated pages over `vehicle_yard_vin (source, location_code, vin)`
 * straight into a gzip packer so concurrent loads stay well below Cloudflare
 * Workers' 128 MiB isolate ceiling. Returns undefined for sources that need no
 * DB context. */
export const loadSourceCrawlContextData = Effect.fnUntraced(function* (
  source: IngestionSource,
  pageSize = SOURCE_CONTEXT_PAGE_SIZE,
) {
  const sql = yield* SqlClient.SqlClient;
  const boundedPageSize = Math.max(1, Math.floor(pageSize));

  if (source === "pullapart") {
    const packer = createStreamingGzipPacker();
    packer.write('{"kind":"pullapart","rows":[');
    let first = true;
    let cursorLocationCode: string | null = null;
    let cursorVin: string | null = null;

    while (true) {
      const raw: readonly unknown[] =
        cursorLocationCode === null || cursorVin === null
          ? yield* sql`SELECT
              vin,
              stock_number AS "stockNumber",
              location_code AS "locationCode",
              color,
              image_url AS "imageUrl",
              engine,
              trim,
              transmission
              FROM inventory.vehicle
              WHERE source = 'pullapart'
              ORDER BY location_code, vin
              LIMIT ${boundedPageSize}`
          : yield* sql`SELECT
              vin,
              stock_number AS "stockNumber",
              location_code AS "locationCode",
              color,
              image_url AS "imageUrl",
              engine,
              trim,
              transmission
              FROM inventory.vehicle
              WHERE source = 'pullapart'
                AND (location_code, vin) > (${cursorLocationCode}, ${cursorVin})
              ORDER BY location_code, vin
              LIMIT ${boundedPageSize}`;

      for (const item of raw) {
        if (!isPullapartRow(item)) {
          return yield* Effect.fail(
            new Error("Invalid pullapart row returned from inventory.vehicle."),
          );
        }

        if (!first) packer.write(",");

        first = false;
        packer.write(
          JSON.stringify([
            item.vin,
            item.stockNumber,
            item.locationCode,
            item.color,
            item.imageUrl,
            item.engine,
            item.trim,
            item.transmission,
          ]),
        );
        cursorLocationCode = item.locationCode;
        cursorVin = item.vin;
      }

      if (raw.length < boundedPageSize) break;
    }

    packer.write("]}");

    return yield* packer.finish();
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
    const packer = createStreamingGzipPacker();
    packer.write('{"kind":"hollanderstores","vinMakes":{');
    let first = true;
    let cursorLocationCode: string | null = null;
    let cursorVin: string | null = null;

    while (true) {
      const raw: readonly unknown[] =
        cursorLocationCode === null || cursorVin === null
          ? yield* sql`SELECT
              vin,
              make,
              location_code AS "locationCode"
              FROM inventory.vehicle
              WHERE source = 'hollanderstores'
              ORDER BY location_code, vin
              LIMIT ${boundedPageSize}`
          : yield* sql`SELECT
              vin,
              make,
              location_code AS "locationCode"
              FROM inventory.vehicle
              WHERE source = 'hollanderstores'
                AND (location_code, vin) > (${cursorLocationCode}, ${cursorVin})
              ORDER BY location_code, vin
              LIMIT ${boundedPageSize}`;

      for (const item of raw) {
        if (!isHollanderVinMakeRow(item)) {
          return yield* Effect.fail(
            new Error("Invalid hollanderstores row returned from inventory.vehicle."),
          );
        }

        if (!first) packer.write(",");

        first = false;
        packer.write(`${JSON.stringify(item.vin)}:${JSON.stringify(item.make)}`);
        cursorLocationCode = item.locationCode;
        cursorVin = item.vin;
      }

      if (raw.length < boundedPageSize) break;
    }

    packer.write("}}");

    return yield* packer.finish();
  }

  return undefined;
});
