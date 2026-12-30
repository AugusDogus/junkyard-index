import { gunzipSync } from "node:zlib";
import { RuntimeContext } from "alchemy";
import {
  CensusVehicle as EngineCensusVehicleSchema,
  type CensusVehicle,
  type PriorRunSnapshot,
} from "@junkyard-index/crawlers/engine/public";
import { IngestionSource } from "@junkyard-index/inventory/source";
import { Cause, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import type { HandoffBucket } from "./handoff-store.ts";
import { createStreamingGzipPacker } from "./source-context.ts";

const DEFAULT_PRIOR_RUN_PAGE_SIZE = 5_000;
const MAX_PRIOR_SNAPSHOT_DECODE_BYTES = 256 * 1024 * 1024;
const PRIOR_SNAPSHOT_FILENAME = "prior-snapshot.json.gz";

/**
 * Hard ceiling on live vehicles loaded into a 128 MiB Cloudflare Worker isolate
 * for in-Worker unified engine execution. Sources above this ceiling (e.g.
 * 33k-65k multi-yard feeds) require per-yard loading or container execution
 * before being added to `UNIFIED_ENGINE_LIVE_SOURCES`.
 */
export const MAX_WORKER_ENGINE_PRIOR_VEHICLES = 15_000;

const ISO_DAY_PREFIX_RE = /^(\d{4}-\d{2}-\d{2})/u;
const nullStr = Schema.NullOr(Schema.String);

export class PriorRunSnapshotLoadError extends Schema.TaggedError<PriorRunSnapshotLoadError>()(
  "PriorRunSnapshotLoadError",
  {
    source: Schema.String,
    message: Schema.String,
    transient: Schema.Boolean,
  },
) {}

const PriorVehicleRow = Schema.Struct({
  vin: Schema.NonEmptyString,
  year: Schema.Int,
  make: Schema.NonEmptyString,
  model: Schema.NonEmptyString,
  sourceMake: nullStr,
  sourceModel: nullStr,
  color: nullStr,
  stockNumber: nullStr,
  imageUrl: nullStr,
  availableDate: nullStr,
  locationCode: Schema.NonEmptyString,
  locationName: Schema.String,
  locationCity: Schema.String,
  state: Schema.String,
  stateAbbr: Schema.String,
  lat: Schema.Finite.check(Schema.isBetween({ minimum: -90, maximum: 90 })),
  lng: Schema.Finite.check(Schema.isBetween({ minimum: -180, maximum: 180 })),
  section: nullStr,
  row: nullStr,
  space: nullStr,
  detailsUrl: nullStr,
  partsUrl: nullStr,
  pricesUrl: nullStr,
  engine: nullStr,
  trim: nullStr,
  transmission: nullStr,
});

const PriorVehicleRowArray = Schema.Array(PriorVehicleRow);

const SerializedPriorRunSnapshot = Schema.Struct({
  version: Schema.Literal(1),
  source: IngestionSource,
  priorVehiclesByYard: Schema.Record(
    Schema.NonEmptyString,
    Schema.Array(EngineCensusVehicleSchema),
  ),
});

const SerializedPriorRunSnapshotFromJson = Schema.fromJsonString(SerializedPriorRunSnapshot);

function normalizeAvailableDate(raw: string | null): string | null {
  if (raw === null) return null;

  const trimmed = raw.trim();

  if (trimmed.length === 0) return null;

  const match = ISO_DAY_PREFIX_RE.exec(trimmed);

  return match?.[1] ?? trimmed;
}

function rowToCensusVehicle(
  source: IngestionSource,
  row: typeof PriorVehicleRow.Type,
): CensusVehicle {
  return {
    source,
    vin: row.vin,
    year: row.year,
    make: row.make,
    model: row.model,
    sourceMake: row.sourceMake,
    sourceModel: row.sourceModel,
    color: row.color,
    stockNumber: row.stockNumber,
    imageUrl: row.imageUrl,
    availableDate: normalizeAvailableDate(row.availableDate),
    locationCode: row.locationCode,
    locationName: row.locationName,
    locationCity: row.locationCity,
    state: row.state,
    stateAbbr: row.stateAbbr,
    lat: row.lat,
    lng: row.lng,
    section: row.section,
    row: row.row,
    space: row.space,
    detailsUrl: row.detailsUrl,
    partsUrl: row.partsUrl,
    pricesUrl: row.pricesUrl,
    engine: row.engine,
    trim: row.trim,
    transmission: row.transmission,
  };
}

function queryPriorVehiclePage(
  sql: SqlClient.SqlClient,
  source: IngestionSource,
  cursorLocationCode: string | null,
  cursorVin: string | null,
  boundedPageSize: number,
) {
  return (
    cursorLocationCode === null || cursorVin === null
      ? sql`SELECT
          vin,
          year,
          make,
          model,
          source_make AS "sourceMake",
          source_model AS "sourceModel",
          color,
          stock_number AS "stockNumber",
          image_url AS "imageUrl",
          available_date AS "availableDate",
          location_code AS "locationCode",
          location_name AS "locationName",
          location_city AS "locationCity",
          state,
          state_abbr AS "stateAbbr",
          lat,
          lng,
          section,
          "row",
          space,
          details_url AS "detailsUrl",
          parts_url AS "partsUrl",
          prices_url AS "pricesUrl",
          engine,
          trim,
          transmission
          FROM inventory.vehicle
          WHERE source = ${source}
            AND missing_since_at IS NULL
          ORDER BY location_code, vin
          LIMIT ${boundedPageSize}`
      : sql`SELECT
          vin,
          year,
          make,
          model,
          source_make AS "sourceMake",
          source_model AS "sourceModel",
          color,
          stock_number AS "stockNumber",
          image_url AS "imageUrl",
          available_date AS "availableDate",
          location_code AS "locationCode",
          location_name AS "locationName",
          location_city AS "locationCity",
          state,
          state_abbr AS "stateAbbr",
          lat,
          lng,
          section,
          "row",
          space,
          details_url AS "detailsUrl",
          parts_url AS "partsUrl",
          prices_url AS "pricesUrl",
          engine,
          trim,
          transmission
          FROM inventory.vehicle
          WHERE source = ${source}
            AND missing_since_at IS NULL
            AND (location_code, vin) > (${cursorLocationCode}, ${cursorVin})
          ORDER BY location_code, vin
          LIMIT ${boundedPageSize}`
  ).pipe(
    Effect.mapError(
      (cause) =>
        new PriorRunSnapshotLoadError({
          source,
          message: `Failed to query prior live vehicles for ${source} from inventory.vehicle: ${String(cause)}`,
          transient: true,
        }),
    ),
  );
}

/**
 * Canonical R2 key for a streamed container-tier prior-run snapshot under the
 * run's `engine-parts/` namespace so `clearProgressCheckpoint` and the 2-day
 * R2 lifecycle rule clean it up automatically.
 */
export function enginePriorSnapshotR2Key(scope: {
  readonly day: string;
  readonly source: IngestionSource;
  readonly runId: string;
}): string {
  return `engine-parts/${scope.day}/${scope.source}/${scope.runId}/${PRIOR_SNAPSHOT_FILENAME}`;
}

export interface StreamedPriorRunSnapshotSummary {
  readonly key: string;
  readonly vehicleCount: number;
  readonly yardCount: number;
  readonly compressedBytes: number;
}

/**
 * Decodes a gzip-compressed prior-run snapshot produced by
 * `streamEnginePriorRunSnapshotToR2` back into a `PriorRunSnapshot` matching
 * `loadEnginePriorRunSnapshot` exactly.
 */
export function decodeEnginePriorRunSnapshotBytes(
  bytes: Uint8Array,
  expectedSource: IngestionSource,
): Effect.Effect<PriorRunSnapshot, PriorRunSnapshotLoadError> {
  return Effect.gen(function* () {
    const jsonText = yield* Effect.try({
      try: () =>
        gunzipSync(bytes, { maxOutputLength: MAX_PRIOR_SNAPSHOT_DECODE_BYTES }).toString("utf8"),
      catch: (cause) =>
        new PriorRunSnapshotLoadError({
          source: expectedSource,
          message: `Failed to gunzip prior snapshot for ${expectedSource}: ${String(cause)}`,
          transient: false,
        }),
    });

    const parsed = yield* Schema.decodeUnknownEffect(SerializedPriorRunSnapshotFromJson)(
      jsonText,
    ).pipe(
      Effect.mapError(
        (cause) =>
          new PriorRunSnapshotLoadError({
            source: expectedSource,
            message: `Invalid prior snapshot payload for ${expectedSource}: ${String(cause)}`,
            transient: false,
          }),
      ),
    );

    if (parsed.source !== expectedSource) {
      return yield* Effect.fail(
        new PriorRunSnapshotLoadError({
          source: expectedSource,
          message: `Prior snapshot source mismatch: expected ${expectedSource}, got ${parsed.source}.`,
          transient: false,
        }),
      );
    }

    const priorVehiclesByYard = new Map<string, readonly CensusVehicle[]>();
    const priorCountsByYard = new Map<string, number>();

    for (const [yardCode, vehicles] of Object.entries(parsed.priorVehiclesByYard)) {
      if (vehicles.length === 0) continue;

      priorVehiclesByYard.set(yardCode, vehicles);
      priorCountsByYard.set(yardCode, vehicles.length);
    }

    return {
      priorCountsByYard,
      priorVehiclesByYard,
    };
  });
}

/**
 * Streams all live (`missing_since_at IS NULL`) vehicles for `source` from
 * `inventory.vehicle` via keyset pagination (5,000 rows/page, no 15k cap)
 * directly through a streaming gzip packer and stores the resulting `.json.gz`
 * snapshot in R2 at `key`.
 *
 * Peak memory inside `DailyIngestion` stays around one 5,000-row page plus the
 * compressed output buffer (~5 MiB even for 65k-70k vehicle sources).
 */
export const streamEnginePriorRunSnapshotToR2 = Effect.fnUntraced(function* (
  source: IngestionSource,
  bucket: HandoffBucket,
  key: string,
  pageSize = DEFAULT_PRIOR_RUN_PAGE_SIZE,
): Effect.fn.Return<
  StreamedPriorRunSnapshotSummary,
  PriorRunSnapshotLoadError,
  SqlClient.SqlClient
> {
  const sql = yield* SqlClient.SqlClient;
  const boundedPageSize = Math.max(1, Math.floor(pageSize));
  const packer = createStreamingGzipPacker();

  packer.write(`{"version":1,"source":${JSON.stringify(source)},"priorVehiclesByYard":{`);

  let cursorLocationCode: string | null = null;
  let cursorVin: string | null = null;
  let currentYardCode: string | null = null;
  let firstInYard = true;
  let vehicleCount = 0;
  let yardCount = 0;

  while (true) {
    const rawRows: readonly unknown[] = yield* queryPriorVehiclePage(
      sql,
      source,
      cursorLocationCode,
      cursorVin,
      boundedPageSize,
    );

    const decodedRows = yield* Schema.decodeUnknownEffect(PriorVehicleRowArray)(rawRows).pipe(
      Effect.mapError(
        (cause) =>
          new PriorRunSnapshotLoadError({
            source,
            message: `Invalid prior vehicle row for ${source} in inventory.vehicle: ${String(cause)}`,
            transient: false,
          }),
      ),
    );

    for (const row of decodedRows) {
      if (row.locationCode !== currentYardCode) {
        if (currentYardCode !== null) {
          packer.write("],");
        }

        packer.write(`${JSON.stringify(row.locationCode)}:[`);
        currentYardCode = row.locationCode;
        firstInYard = true;
        yardCount += 1;
      }

      if (!firstInYard) {
        packer.write(",");
      }

      firstInYard = false;
      packer.write(JSON.stringify(rowToCensusVehicle(source, row)));
      vehicleCount += 1;
      cursorLocationCode = row.locationCode;
      cursorVin = row.vin;
    }

    if (decodedRows.length < boundedPageSize) break;
  }

  if (currentYardCode !== null) {
    packer.write("]");
  }

  packer.write("}}");

  const compressed = yield* packer.finishBytes().pipe(
    Effect.mapError(
      (cause) =>
        new PriorRunSnapshotLoadError({
          source,
          message: `Failed to gzip prior snapshot for ${source}: ${cause.message}`,
          transient: true,
        }),
    ),
  );

  yield* bucket
    .put(key, compressed, {
      httpMetadata: { contentType: "application/gzip" },
    })
    .pipe(
      Effect.provide(RuntimeContext.phantom),
      Effect.asVoid,
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.fail(
              new PriorRunSnapshotLoadError({
                source,
                message: `Failed to store prior snapshot ${key} in R2 for ${source}: ${Cause.pretty(cause).slice(0, 500)}`,
                transient: true,
              }),
            ),
      ),
    );

  return {
    key,
    vehicleCount,
    yardCount,
    compressedBytes: compressed.byteLength,
  };
});

/**
 * Loads all live (`missing_since_at IS NULL`) vehicles for `source` from
 * `inventory.vehicle` and builds a complete `PriorRunSnapshot` for the unified
 * crawler engine.
 *
 * Fail-closed contract:
 * - Any SQL or schema decoding error fails with `PriorRunSnapshotLoadError`;
 *   this loader never fabricates an empty snapshot on DB error.
 * - Every yard in `priorCountsByYard` with positive count has all of its live
 *   vehicles present in `priorVehiclesByYard`, preserving `source_make`,
 *   `source_model`, and exact `image_url` values as stored in Postgres.
 */
export const loadEnginePriorRunSnapshot = Effect.fnUntraced(function* (
  source: IngestionSource,
  pageSize = DEFAULT_PRIOR_RUN_PAGE_SIZE,
  maxVehicles = MAX_WORKER_ENGINE_PRIOR_VEHICLES,
): Effect.fn.Return<PriorRunSnapshot, PriorRunSnapshotLoadError, SqlClient.SqlClient> {
  const sql = yield* SqlClient.SqlClient;
  const boundedPageSize = Math.max(1, Math.floor(pageSize));
  const boundedMaxVehicles = Math.max(1, Math.floor(maxVehicles));
  const priorVehiclesByYard = new Map<string, CensusVehicle[]>();
  const priorCountsByYard = new Map<string, number>();

  let cursorLocationCode: string | null = null;
  let cursorVin: string | null = null;
  let totalLoaded = 0;

  while (true) {
    const rawRows: readonly unknown[] = yield* queryPriorVehiclePage(
      sql,
      source,
      cursorLocationCode,
      cursorVin,
      boundedPageSize,
    );

    const decodedRows = yield* Schema.decodeUnknownEffect(PriorVehicleRowArray)(rawRows).pipe(
      Effect.mapError(
        (cause) =>
          new PriorRunSnapshotLoadError({
            source,
            message: `Invalid prior vehicle row for ${source} in inventory.vehicle: ${String(cause)}`,
            transient: false,
          }),
      ),
    );

    for (const row of decodedRows) {
      totalLoaded += 1;

      if (totalLoaded > boundedMaxVehicles) {
        return yield* Effect.fail(
          new PriorRunSnapshotLoadError({
            source,
            message: `Prior live inventory for ${source} exceeds the ${boundedMaxVehicles}-vehicle Cloudflare Worker memory limit (exceeded at row ${totalLoaded}). Large sources require per-yard loading or container execution before enabling in UNIFIED_ENGINE_LIVE_SOURCES.`,
            transient: false,
          }),
        );
      }

      const vehicle = rowToCensusVehicle(source, row);
      const existing = priorVehiclesByYard.get(row.locationCode);

      if (existing === undefined) {
        priorVehiclesByYard.set(row.locationCode, [vehicle]);
      } else {
        existing.push(vehicle);
      }

      priorCountsByYard.set(row.locationCode, (priorCountsByYard.get(row.locationCode) ?? 0) + 1);
      cursorLocationCode = row.locationCode;
      cursorVin = row.vin;
    }

    if (decodedRows.length < boundedPageSize) break;
  }

  return {
    priorCountsByYard,
    priorVehiclesByYard,
  };
});
