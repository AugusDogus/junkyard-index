import { VehicleName } from "@junkyard-index/inventory/vehicle-name";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import type { CensusKeptVehicle, CensusKeptYard } from "../publication/contracts.ts";
import { ChunkRunnerError, type ChunkRunner } from "./container-client.ts";
import type { UrgiisPreservedModels } from "./contracts.ts";

export interface LiveUrgiisVehicle {
  readonly vin: string;
  readonly location_code: string;
  readonly make: string;
  readonly model: string;
  readonly source_make: string | null;
  readonly source_model: string | null;
  readonly details_url: string | null;
}

/**
 * Extracts `<MAKE>/<MODEL>` from a stored URG IIS vehicle detail URL
 * (`/<pathStyle>/<MAKE>/<MODEL>/<STOCK>/<YEAR>` where `pathStyle` is `parts`
 * or `used-parts`). Returns `null` for non-model URLs such as `/latest-arrivals/`.
 */
export function extractUrgiisModelSlug(detailsUrl: string | null): string | null {
  if (!detailsUrl) return null;

  const url = URL.parse(detailsUrl);

  if (!url) return null;

  const segments = url.pathname.split("/").filter(Boolean);

  if (segments.length !== 5) return null;

  const [style, make, model] = segments;

  if ((style !== "parts" && style !== "used-parts") || !make || !model) return null;

  return `${make}/${model}`;
}

function modelIdentityKey(make: string, model: string): string | null {
  const mk = VehicleName.makeKey(make);
  const md = VehicleName.modelKey(make, model);

  return mk && md ? `${mk}\0${md}` : null;
}

/**
 * Maps live URG yard vehicles into general `CensusKeptVehicle` entries:
 * - Vehicles with a `<MAKE>/<MODEL>` URL path are kept iff that slug is unreadable.
 * - Vehicles lacking a model path (e.g. `/latest-arrivals/`) are kept unless
 *   their make/model clearly matches a model read in full during the run.
 */
export function selectUrgiisKeptVehicles(
  candidates: readonly LiveUrgiisVehicle[],
  spec: UrgiisPreservedModels,
): CensusKeptVehicle[] {
  const unreadableSlugs = new Set(spec.unreadableModels.map((slug) => slug.toUpperCase()));
  const readModelKeys = new Set<string>();

  for (const item of spec.readModels) {
    const key = modelIdentityKey(item.make, item.model);

    if (key) readModelKeys.add(key);
  }

  const kept: CensusKeptVehicle[] = [];

  for (const vehicle of candidates) {
    const slug = extractUrgiisModelSlug(vehicle.details_url);

    if (slug !== null) {
      const upper = slug.toUpperCase();

      if (unreadableSlugs.has(upper)) {
        kept.push({ vin: vehicle.vin, reason: `urgiis:unreadable-model:${upper}` });
      }

      continue;
    }

    const primaryKey = modelIdentityKey(vehicle.make, vehicle.model);

    const sourceKey =
      vehicle.source_make && vehicle.source_model
        ? modelIdentityKey(vehicle.source_make, vehicle.source_model)
        : null;

    const matchesReadModel =
      (primaryKey !== null && readModelKeys.has(primaryKey)) ||
      (sourceKey !== null && readModelKeys.has(sourceKey));

    if (!matchesReadModel) {
      kept.push({ vin: vehicle.vin, reason: "urgiis:unreadable-ambiguous-url" });
    }
  }

  return kept;
}

/** Resolves URG `preservedModels` directives against live Postgres `inventory.vehicle`
 * into the general `CensusKeptYard[]` contract consumed by `census-driver` and `source.ts`. */
export const resolveUrgiisKeptYards = Effect.fnUntraced(function* (
  specs: readonly UrgiisPreservedModels[],
) {
  const keptYards: CensusKeptYard[] = [];

  if (specs.length === 0) return keptYards;

  const sql = yield* SqlClient.SqlClient;
  const codes = [...new Set(specs.map((s) => s.code))];

  const liveRows = yield* sql<LiveUrgiisVehicle>`
    SELECT vin, location_code, make, model, source_make, source_model, details_url
    FROM inventory.vehicle
    WHERE source = 'urgiis'
      AND missing_since_at IS NULL
      AND location_code IN (SELECT jsonb_array_elements_text(${JSON.stringify(codes)}::jsonb))`;

  const byCode = new Map<string, LiveUrgiisVehicle[]>();

  for (const row of liveRows) {
    const list = byCode.get(row.location_code) ?? [];
    list.push(row);
    byCode.set(row.location_code, list);
  }

  for (const spec of specs) {
    const [first, ...rest] = selectUrgiisKeptVehicles(byCode.get(spec.code) ?? [], spec);

    if (first) keptYards.push({ code: spec.code, vehicles: [first, ...rest] });
  }

  return keptYards;
});

/** Wraps a `ChunkRunner` for `urgiis` to resolve container `preservedModels` into general `keptYards`. */
export function wrapUrgiisChunkRunner(
  runner: ChunkRunner,
  resolve: (specs: readonly UrgiisPreservedModels[]) => Effect.Effect<CensusKeptYard[], unknown>,
): ChunkRunner {
  const resolvedCodes = new Set<string>();

  return {
    runChunk: (request) =>
      runner.runChunk(request).pipe(
        Effect.flatMap((chunk) => {
          if (chunk.restart) resolvedCodes.clear();

          const specs = (chunk.preservedModels ?? []).filter((s) => !resolvedCodes.has(s.code));

          if (specs.length === 0) return Effect.succeed(chunk);

          return resolve(specs).pipe(
            Effect.map((keptYards) => {
              for (const spec of specs) resolvedCodes.add(spec.code);

              if (keptYards.length === 0) return chunk;

              return {
                ...chunk,
                keptYards: [...(chunk.keptYards ?? []), ...keptYards],
              };
            }),
            Effect.mapError(
              (cause) =>
                new ChunkRunnerError({
                  message: `Failed to resolve URG preserved models into keptYards: ${String(cause)}`,
                  transient: true,
                }),
            ),
          );
        }),
      ),
  };
}
