import type { CensusVehicle, PriorRunSnapshot } from "@junkyard-index/crawlers/engine/public";
import type { IngestionSource } from "@junkyard-index/inventory/source";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";

const DEFAULT_PRIOR_RUN_PAGE_SIZE = 5_000;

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

function normalizeAvailableDate(raw: string | null): string | null {
  if (raw === null) return null;

  const trimmed = raw.trim();

  if (trimmed.length === 0) return null;

  const match = ISO_DAY_PREFIX_RE.exec(trimmed);

  return match?.[1] ?? trimmed;
}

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
    const rawRows: readonly unknown[] = yield* (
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

      const vehicle: CensusVehicle = {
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
