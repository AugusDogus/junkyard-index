import { Data, Effect, RateLimiter } from "effect";
import { fetchPullNSavePage, PullNSaveProviderError } from "./pullnsave-client";
import type { ConnectorChunkResult } from "./connector-chunk";
import type { Yard } from "~/lib/yard";
import { createPullNSaveYardResolver } from "./pullnsave-yard-directory";
import { PullNSaveYardListChallengeError } from "./pullnsave-yard-list";
import { ProviderNotReadyDeferred } from "./provider-chunk-clock";
import type { OnYards } from "./yard-metadata";
import { transformPullNSaveVehicle } from "./pullnsave-transform";
import type { ProviderRequestGate } from "./provider-http-client";
import type { PullNSaveCanonicalVehicle } from "./pullnsave-transform";

const PROVIDER_PAGE_SIZE = 100;
export const PULLNSAVE_MAX_CATALOG_PAGES = 1_000;
// The provider sits behind a small IIS deployment; keep request volume polite.
export const PULLNSAVE_REQUEST_INTERVAL = "1500 millis";

export class PullNSaveStreamError extends Data.TaggedError(
  "PullNSaveStreamError",
)<{
  message: string;
}> {}

export type PullNSaveStreamResult = ConnectorChunkResult<"pullnsave", number>;

interface PullNSaveStreamOptions<E, R> {
  cachedYards?: readonly Yard[];
  onYards?: OnYards;
  onBatch: (vehicles: PullNSaveCanonicalVehicle[]) => Effect.Effect<void, E, R>;
  startCursor?: number;
  maxPages?: number;
}

export function streamPullNSaveInventoryWithRequestGate<E, R>(
  options: PullNSaveStreamOptions<E, R>,
  requestGate: ProviderRequestGate,
): Effect.Effect<
  PullNSaveStreamResult,
  PullNSaveProviderError | PullNSaveStreamError | ProviderNotReadyDeferred | E,
  R
> {
  return Effect.gen(function* () {
    const seen = new Map<string, PullNSaveCanonicalVehicle>();
    const observedVins = new Set<string>();
    let pagesProcessed = 0;
    let recordsProcessed = 0;
    let recordsExcluded = 0;
    let recordsRejected = 0;
    let duplicateVehicles = 0;
    const resolveYard = yield* createPullNSaveYardResolver(
      requestGate,
      options.cachedYards,
    ).pipe(
      Effect.mapError((cause) =>
        cause instanceof PullNSaveYardListChallengeError
          ? new ProviderNotReadyDeferred({
              provider: "Pull-N-Save",
              detail: cause.message,
            })
          : new PullNSaveStreamError({
              message: `Pull-N-Save could not verify current yard eligibility: ${cause.message}. Retry the public yard list before resuming ingestion; no batches were emitted.`,
            }),
      ),
    );
    const unlistedYards = new Map<number, number>();
    const unresolvedYards = new Map<
      number,
      { count: number; reason: string }
    >();
    const reportedYards = new Set<number>();
    const startPage = Math.max(1, options.startCursor ?? 1);
    const maxPages = Math.max(1, options.maxPages ?? Number.MAX_SAFE_INTEGER);
    let nextPage = startPage;
    let complete = false;

    while (!complete && pagesProcessed < maxPages) {
      if (nextPage > PULLNSAVE_MAX_CATALOG_PAGES) {
        return yield* new PullNSaveStreamError({
          message: `Pull-N-Save exceeded the maximum catalog size of ${PULLNSAVE_MAX_CATALOG_PAGES} pages`,
        });
      }

      // One page per iteration so ingestion stops immediately at the first
      // short page and request volume stays minimal.
      const records = yield* fetchPullNSavePage({
        pageNumber: nextPage,
        pageSize: PROVIDER_PAGE_SIZE,
        requestGate,
      }).pipe(
        Effect.mapError(
          (cause) => new PullNSaveProviderError({ page: nextPage, cause }),
        ),
      );

      if (records.length > PROVIDER_PAGE_SIZE) {
        return yield* new PullNSaveStreamError({
          message: `Pull-N-Save page ${nextPage} exceeded the expected ${PROVIDER_PAGE_SIZE}-record page size`,
        });
      }
      if (records.length === 0) {
        complete = true;
        pagesProcessed += 1;
        nextPage += 1;
        break;
      }
      recordsProcessed += records.length;

      const batch: PullNSaveCanonicalVehicle[] = [];
      for (const record of records) {
        const resolution = yield* resolveYard(record.astStoreNumber);
        if (resolution.status === "unlisted") {
          recordsExcluded += 1;
          unlistedYards.set(
            record.astStoreNumber,
            (unlistedYards.get(record.astStoreNumber) ?? 0) + 1,
          );
          continue;
        }
        if (resolution.status === "unresolved") {
          recordsExcluded += 1;
          const vin = record.vin?.trim().toUpperCase();
          if (vin) observedVins.add(vin);
          const previous = unresolvedYards.get(record.astStoreNumber);
          unresolvedYards.set(record.astStoreNumber, {
            count: (previous?.count ?? 0) + 1,
            reason: resolution.reason,
          });
          continue;
        }
        const { yard, metadata } = resolution;
        if (options.onYards && !reportedYards.has(yard.yardNumber)) {
          yield* options.onYards([metadata]);
          reportedYards.add(yard.yardNumber);
        }
        const vehicle = transformPullNSaveVehicle(record, yard);
        if (!vehicle) {
          recordsRejected += 1;
          const vin = record.vin?.trim().toUpperCase();
          if (vin) observedVins.add(vin);
          continue;
        }
        if (seen.has(vehicle.vin)) {
          duplicateVehicles += 1;
          continue;
        }
        seen.set(vehicle.vin, vehicle);
        batch.push(vehicle);
      }
      if (batch.length > 0) yield* options.onBatch(batch);

      pagesProcessed += 1;
      nextPage += 1;

      if (records.length < PROVIDER_PAGE_SIZE) {
        complete = true;
        break;
      }
    }

    if (
      complete &&
      startPage === 1 &&
      recordsProcessed === 0 &&
      seen.size === 0 &&
      recordsExcluded === 0 &&
      recordsRejected === 0
    ) {
      return yield* new PullNSaveStreamError({
        message: "Pull-N-Save returned an empty inventory catalog",
      });
    }

    yield* Effect.logInfo(
      `[Pull-N-Save] Ingested ${seen.size} vehicles; excluded=${recordsExcluded} rejected=${recordsRejected} duplicates=${duplicateVehicles}`,
    );

    const warnings = [...unresolvedYards].map(
      ([yardNumber, { count, reason }]) =>
        `Pull-N-Save yard ${yardNumber}: skipped ${count} vehicles because the yard location could not be resolved. ${reason}. Known yards continue; lookup will be retried next chunk/run.`,
    );
    for (const [yardNumber, count] of unlistedYards)
      warnings.push(
        `Pull-N-Save yard ${yardNumber}: skipped ${count} vehicles because it is not listed in the current public inventory selector. These records do not preserve availability; eligibility will be checked next chunk/run.`,
      );
    for (const warning of warnings) yield* Effect.logWarning(warning);

    return {
      source: "pullnsave" as const,
      status: complete ? "complete" : "paused",
      cursor: nextPage,
      count: seen.size,
      errors: [],
      warnings,
      observedVins: [...observedVins],
      pagesProcessed,
      accounting: {
        recordsProcessed,
        recordsExcluded,
        recordsRejected,
        duplicateVehicles,
      },
    };
  });
}

export function streamPullNSaveInventory<E, R>(
  options: PullNSaveStreamOptions<E, R>,
): Effect.Effect<
  PullNSaveStreamResult,
  PullNSaveProviderError | PullNSaveStreamError | ProviderNotReadyDeferred | E,
  R
> {
  return Effect.sleep(PULLNSAVE_REQUEST_INTERVAL).pipe(
    Effect.zipRight(
      Effect.scoped(
        RateLimiter.make({
          limit: 1,
          interval: PULLNSAVE_REQUEST_INTERVAL,
        }).pipe(
          Effect.flatMap((requestGate) =>
            streamPullNSaveInventoryWithRequestGate(options, requestGate),
          ),
        ),
      ),
    ),
  );
}
