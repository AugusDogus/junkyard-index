import { Data, Duration, Effect, RateLimiter } from "effect";
import { PROVIDER_CHUNK_WALL_LIMIT } from "./provider-chunk-clock";
import type { ConnectorChunkResult } from "./connector-chunk";
import type { ProviderRequestGate } from "./provider-http-client";
import {
  fetchIPullUPullCaCatalog,
  type IPullUPullCaRecord,
} from "./ipullupullca-client";
import {
  ipullUPullCaVin,
  isUsableIPullUPullCaRecord,
  transformIPullUPullCaVehicle,
  type IPullUPullCaCanonicalVehicle,
} from "./ipullupullca-transform";
import {
  IPULLUPULLCA_YARD,
  type IPullUPullCaYard,
} from "./ipullupullca-yard-metadata";

/** One atomic CSV checkpoint. Never resume an offset into a changing export. */
export type IPullUPullCaCursor = 0 | 1;
export type IPullUPullCaStreamResult = ConnectorChunkResult<
  "ipullupullca",
  IPullUPullCaCursor
>;
export const IPULLUPULLCA_BATCH_SIZE = 250;

export class IPullUPullCaStreamError extends Data.TaggedError(
  "IPullUPullCaStreamError",
)<{ message: string }> {}

export interface IPullUPullCaStreamOptions<E, R> {
  startCursor?: IPullUPullCaCursor;
  onBatch: (
    vehicles: IPullUPullCaCanonicalVehicle[],
  ) => Effect.Effect<void, E, R>;
  onYards?: (yards: IPullUPullCaYard[]) => Effect.Effect<void, E, R>;
}

export function streamIPullUPullCaInventoryWithRequestGate<E, R>(
  options: IPullUPullCaStreamOptions<E, R>,
  requestGate: ProviderRequestGate,
) {
  return Effect.gen(function* () {
    const cursor = options.startCursor ?? 0;
    if (cursor !== 0 && cursor !== 1)
      return yield* new IPullUPullCaStreamError({
        message:
          "iPull-uPull Canada cursor must be 0 (pending) or 1 (complete); restart with cursor 0.",
      });
    const result: IPullUPullCaStreamResult = {
      source: "ipullupullca",
      status: "complete",
      cursor: 1,
      count: 0,
      errors: [],
      warnings: [],
      observedVins: [],
      pagesProcessed: 0,
      accounting: {
        recordsProcessed: 0,
        recordsExcluded: 0,
        recordsRejected: 0,
        duplicateVehicles: 0,
      },
    };
    if (cursor === 1) return result;

    const records = yield* fetchIPullUPullCaCatalog(requestGate);
    const accounting = {
      recordsProcessed: records.length,
      recordsExcluded: 0,
      recordsRejected: 0,
      duplicateVehicles: 0,
    };
    const observedVins = new Set<string>();
    const warningCounts = new Map<string, number>();
    const warn = (reason: string) =>
      warningCounts.set(reason, (warningCounts.get(reason) ?? 0) + 1);

    const accepted: IPullUPullCaRecord[] = [];
    for (const record of records) {
      const yardName = record.Yard.trim().toUpperCase();
      if (yardName !== "EDMONTON") {
        accounting.recordsExcluded++;
        warn(
          `unlisted or unidentified yard ${JSON.stringify(yardName)}; no availability preserved`,
        );
        continue;
      }
      if (!isUsableIPullUPullCaRecord(record)) {
        accounting.recordsRejected++;
        const vin = ipullUPullCaVin(record);
        if (vin) observedVins.add(vin);
        warn(
          "invalid VIN/year/make/model; usable observed VINs preserved, inspect vehicle metadata",
        );
        continue;
      }
      accepted.push(record);
    }

    if (accepted.length === 0)
      return yield* new IPullUPullCaStreamError({
        message:
          "iPull-uPull Canada export contains no usable Edmonton vehicles; verify the catalog before retrying. No batches were emitted.",
      });

    // Prefer the newest published arrival date, then stock number.
    accepted.sort(
      (a, b) =>
        b["Date Added"].trim().localeCompare(a["Date Added"].trim()) ||
        a["Stock#"].trim().localeCompare(b["Stock#"].trim()),
    );

    const vehicles: IPullUPullCaCanonicalVehicle[] = [];
    const seen = new Set<string>();
    for (const record of accepted) {
      const vehicle = transformIPullUPullCaVehicle(record, IPULLUPULLCA_YARD);
      if (!vehicle) {
        accounting.recordsRejected++;
        continue;
      }
      if (seen.has(vehicle.vin)) {
        accounting.duplicateVehicles++;
        continue;
      }
      seen.add(vehicle.vin);
      vehicles.push(vehicle);
    }

    if (options.onYards) yield* options.onYards([IPULLUPULLCA_YARD]);
    for (
      let offset = 0;
      offset < vehicles.length;
      offset += IPULLUPULLCA_BATCH_SIZE
    )
      yield* options.onBatch(
        vehicles.slice(offset, offset + IPULLUPULLCA_BATCH_SIZE),
      );

    const warnings = [...warningCounts].map(
      ([reason, count]) => `iPull-uPull Canada: ${count} ${reason}.`,
    );
    for (const warning of warnings) yield* Effect.logWarning(warning);

    return {
      ...result,
      count: vehicles.length,
      pagesProcessed: 1,
      accounting,
      warnings,
      observedVins: [...observedVins],
    };
  }).pipe(
    Effect.timeoutFail({
      duration: PROVIDER_CHUNK_WALL_LIMIT,
      onTimeout: () =>
        new IPullUPullCaStreamError({
          message: `iPull-uPull Canada exceeded the ${Duration.format(PROVIDER_CHUNK_WALL_LIMIT)} atomic checkpoint budget; retry from cursor 0. No terminal checkpoint was returned.`,
        }),
    }),
  );
}

export function streamIPullUPullCaInventory<E, R>(
  options: IPullUPullCaStreamOptions<E, R>,
) {
  return Effect.scoped(
    RateLimiter.make({ limit: 1, interval: "1 second" }).pipe(
      Effect.flatMap((requestGate) =>
        streamIPullUPullCaInventoryWithRequestGate(options, requestGate),
      ),
    ),
  );
}
