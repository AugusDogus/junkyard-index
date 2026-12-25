import { ingestionValidation } from "./ingestion-validation";
import { Data, Effect, Option, RateLimiter } from "effect";
import type { Yard } from "~/lib/yard";
import type { ConnectorChunkResult } from "./connector-chunk";
import { mergePontiacMappings, pontiacQueries } from "./pontiac-catalog";
import {
  fetchPontiacControls,
  fetchPontiacDetail,
  fetchPontiacMakes,
  fetchPontiacModels,
  fetchPontiacSearch,
  fetchPontiacYard,
  fetchPontiacYears,
  PontiacProviderError,
} from "./pontiac-client";
import {
  PONTIAC_MAX_RUN_MS,
  PontiacCursor,
  PontiacCursorSchema,
} from "./pontiac-cursor";
import {
  pontiacColor,
  pontiacComparable,
  samePontiacSearch,
} from "./pontiac-record";
import type { ProviderRequestGate } from "./provider-http-client";
import { ProviderChunkClock } from "./provider-chunk-clock";
import { SourceValidationPolicy } from "./source-validation";
import {
  transformPontiacRecord,
  type PontiacCanonicalVehicle,
} from "./pontiac-transform";

export class PontiacStreamError extends Data.TaggedError("PontiacStreamError")<{
  message: string;
}> {}
interface PontiacOptions<E, R> {
  startCursor?: PontiacCursor;
  maxPages?: number;
  now?: () => number;
  onBatch: (vehicles: PontiacCanonicalVehicle[]) => Effect.Effect<void, E, R>;
  onYards?: (yards: Yard[]) => Effect.Effect<void, E, R>;
}
export type PontiacStreamResult = ConnectorChunkResult<
  "pontiac",
  PontiacCursor
>;
const failure = (message: string) =>
  new PontiacStreamError({
    message:
      "Pontiac " +
      message +
      "; no advanced checkpoint accepted. Previously published inventory is preserved. Inspect the provider response and retry the last validated checkpoint.",
  });

export const PONTIAC_CHUNK_CONCURRENCY = 4;

export function streamPontiacInventoryWithRequestGate<E, R>(
  options: PontiacOptions<E, R>,
  gate: ProviderRequestGate,
) {
  return Effect.gen(function* () {
    const parsed = PontiacCursorSchema.safeParse(
      options.startCursor ?? PontiacCursor.initial,
    );
    const maxPages = options.maxPages ?? 16;
    if (
      !parsed.success ||
      !Number.isSafeInteger(maxPages) ||
      maxPages < 1 ||
      maxPages > 32
    )
      return yield* failure(
        "checkpoint or request budget is invalid, expected a validated cursor and 1-32 requests",
      );
    let cursor: PontiacCursor = parsed.data;
    const now = options.now ?? Date.now;
    const assertRunFresh = (state: PontiacCursor) => {
      if (!("startedAt" in state) || state.startedAt === undefined)
        return Effect.void;
      const currentNow = now();
      if (state.startedAt - currentNow > 5 * 60_000)
        return Effect.fail(
          failure(
            "run start timestamp is more than 5 minutes in the future, so this checkpoint cannot be trusted",
          ),
        );
      if (currentNow - state.startedAt > PONTIAC_MAX_RUN_MS)
        return Effect.fail(
          failure(
            "24-hour crawl limit exceeded, so this run's evidence is too old to publish",
          ),
        );
      return Effect.void;
    };
    const carryStartedAt = (state: PontiacCursor) =>
      "startedAt" in state && state.startedAt !== undefined
        ? { startedAt: state.startedAt }
        : {};
    yield* assertRunFresh(cursor);
    const resumedCrawl =
      options.startCursor !== undefined &&
      options.startCursor.phase !== "start";
    let pagesProcessed = 0;
    let count = 0;
    const observedVins = new Set<string>();
    const accounting = {
      recordsProcessed: 0,
      recordsExcluded: 0,
      recordsRejected: 0,
      duplicateVehicles: 0,
    };
    const unlessDeferred = <A, E2, R2>(effect: Effect.Effect<A, E2, R2>) =>
      effect.pipe(ProviderChunkClock.unlessDeferred(pagesProcessed > 0));
    loop: while (cursor.phase !== "complete" && pagesProcessed < maxPages) {
      const deferHttp403 =
        resumedCrawl ||
        cursor.phase === "models" ||
        cursor.phase === "search" ||
        cursor.phase === "details";
      switch (cursor.phase) {
        case "start": {
          const startedAt = Math.trunc(now());
          const yard = yield* fetchPontiacYard(gate);
          if (options.onYards) yield* options.onYards([yard]);
          cursor = { source: "pontiac", phase: "controls", startedAt };
          break;
        }
        case "controls": {
          const controls = yield* unlessDeferred(
            fetchPontiacControls(gate, deferHttp403),
          );
          if (Option.isNone(controls)) break loop;
          cursor = {
            source: "pontiac",
            phase: "years",
            controls: controls.value,
            ...carryStartedAt(cursor),
          };
          break;
        }
        case "years": {
          const rawYears = yield* unlessDeferred(
            fetchPontiacYears(gate, deferHttp403),
          );
          if (Option.isNone(rawYears)) break loop;
          const years = rawYears.value
            .map((y) => y.modelYear)
            .sort((a, b) => b - a);
          cursor = {
            source: "pontiac",
            phase: "makes",
            controls: cursor.controls,
            years,
            index: 0,
            pairs: [],
            ...carryStartedAt(cursor),
          };
          break;
        }
        case "makes": {
          const remaining = cursor.years.length - cursor.index;
          const batchSize = Math.min(
            PONTIAC_CHUNK_CONCURRENCY,
            remaining,
            maxPages - pagesProcessed,
          );
          const batchYears = cursor.years.slice(
            cursor.index,
            cursor.index + batchSize,
          );
          if (batchYears.length !== batchSize)
            return yield* failure("year checkpoint has no current directory");
          const fetchedBatch = yield* Effect.forEach(
            batchYears,
            (year) =>
              Effect.either(fetchPontiacMakes(year, gate, deferHttp403)).pipe(
                Effect.map((result) => ({ year, result })),
              ),
            { concurrency: PONTIAC_CHUNK_CONCURRENCY },
          );
          let nextCursor = cursor;
          for (const item of fetchedBatch) {
            if (item.result._tag === "Left") {
              cursor = nextCursor;
              const deferred = yield* Effect.fail(item.result.left).pipe(
                ProviderChunkClock.unlessDeferred(pagesProcessed > 0),
              );
              if (Option.isNone(deferred)) break loop;
              return deferred.value;
            }
            const pairs = [
              ...nextCursor.pairs,
              ...item.result.right.map((m) => ({
                year: item.year,
                make: m.vehicleMake,
              })),
            ];
            pagesProcessed++;
            if (nextCursor.index + 1 === nextCursor.years.length) {
              if (pairs.length === 0)
                return yield* failure("native make directories were all empty");
              cursor = {
                source: "pontiac",
                phase: "models",
                controls: nextCursor.controls,
                pairs,
                index: 0,
                mappings: [],
                ...carryStartedAt(nextCursor),
              };
              continue loop;
            }
            nextCursor = {
              ...nextCursor,
              index: nextCursor.index + 1,
              pairs,
            };
          }
          cursor = nextCursor;
          continue loop;
        }
        case "models": {
          const remaining = cursor.pairs.length - cursor.index;
          const batchSize = Math.min(
            PONTIAC_CHUNK_CONCURRENCY,
            remaining,
            maxPages - pagesProcessed,
          );
          const batchPairs = cursor.pairs.slice(
            cursor.index,
            cursor.index + batchSize,
          );
          if (batchPairs.length !== batchSize)
            return yield* failure(
              "model checkpoint has no current year/make directory",
            );
          const fetchedBatch = yield* Effect.forEach(
            batchPairs,
            (pair) =>
              Effect.either(
                fetchPontiacModels(pair.year, pair.make, gate, deferHttp403),
              ).pipe(Effect.map((result) => ({ pair, result }))),
            { concurrency: PONTIAC_CHUNK_CONCURRENCY },
          );
          let nextCursor = cursor;
          for (const item of fetchedBatch) {
            if (item.result._tag === "Left") {
              cursor = nextCursor;
              const deferred = yield* Effect.fail(item.result.left).pipe(
                ProviderChunkClock.unlessDeferred(pagesProcessed > 0),
              );
              if (Option.isNone(deferred)) break loop;
              return deferred.value;
            }
            const mappings = mergePontiacMappings(
              nextCursor.mappings,
              item.result.right.map((m) => ({ ...item.pair, ...m })),
            );
            pagesProcessed++;
            if (nextCursor.index + 1 === nextCursor.pairs.length) {
              const queries = pontiacQueries(mappings);
              if (queries.length === 0)
                return yield* failure(
                  "native model directories were all empty",
                );
              cursor = {
                source: "pontiac",
                phase: "search",
                controls: nextCursor.controls,
                queries,
                index: 0,
                donors: [],
                ...carryStartedAt(nextCursor),
              };
              continue loop;
            }
            nextCursor = {
              ...nextCursor,
              index: nextCursor.index + 1,
              mappings,
            };
          }
          cursor = nextCursor;
          continue loop;
        }
        case "search": {
          const remaining = cursor.queries.length - cursor.index;
          const batchSize = Math.min(
            PONTIAC_CHUNK_CONCURRENCY,
            remaining,
            maxPages - pagesProcessed,
          );
          const batchQueries = cursor.queries.slice(
            cursor.index,
            cursor.index + batchSize,
          );
          if (batchQueries.length !== batchSize)
            return yield* failure(
              "search checkpoint has no current native query",
            );
          const fetchedBatch = yield* Effect.forEach(
            batchQueries,
            (query) =>
              Effect.either(fetchPontiacSearch(query, gate, deferHttp403)).pipe(
                Effect.map((result) => ({ query, result })),
              ),
            { concurrency: PONTIAC_CHUNK_CONCURRENCY },
          );
          let nextCursor = cursor;
          for (const item of fetchedBatch) {
            if (item.result._tag === "Left") {
              cursor = nextCursor;
              const deferred = yield* Effect.fail(item.result.left).pipe(
                ProviderChunkClock.unlessDeferred(pagesProcessed > 0),
              );
              if (Option.isNone(deferred)) break loop;
              return deferred.value;
            }
            const rows = item.result.right;
            const donors = new Map(
              nextCursor.donors.map((d) => [d.vehicleID, d]),
            );
            const stocks = new Map(
              nextCursor.donors.flatMap((d) =>
                d.stockID ? [[d.stockID, d.vehicleID] as const] : [],
              ),
            );
            for (const row of rows) {
              const previous = donors.get(row.vehicleID);
              if (
                (previous && !samePontiacSearch(previous, row)) ||
                (row.stockID &&
                  stocks.has(row.stockID) &&
                  stocks.get(row.stockID) !== row.vehicleID)
              )
                return yield* failure(
                  "searches disagree on donor or stock identity " +
                    row.vehicleID,
                );
              donors.set(row.vehicleID, {
                ...row,
                stockID: row.stockID ?? previous?.stockID ?? null,
                colorOfVehicle:
                  pontiacColor(row.colorOfVehicle) ??
                  pontiacColor(previous?.colorOfVehicle),
                yardRow: row.yardRow ?? previous?.yardRow ?? null,
              });
              if (row.stockID) stocks.set(row.stockID, row.vehicleID);
            }
            pagesProcessed++;
            if (nextCursor.index + 1 === nextCursor.queries.length) {
              for (const control of nextCursor.controls) {
                const donor = donors.get(control.vehicleID);
                if (
                  !donor ||
                  donor.modelYear !== control.modelYear ||
                  pontiacComparable(donor.modelMake) !==
                    pontiacComparable(control.vehicleMake) ||
                  pontiacComparable(donor.modelName) !==
                    pontiacComparable(control.modelName)
                )
                  return yield* failure(
                    "search enumeration did not recover recent-arrival control " +
                      control.vehicleID,
                  );
              }
              cursor = {
                source: "pontiac",
                phase: "details",
                donors: [...donors.values()],
                index: 0,
                excluded: 0,
                rejected: 0,
                emitted: 0,
                vins: [],
                images: [],
                ...carryStartedAt(nextCursor),
              };
              continue loop;
            }
            nextCursor = {
              ...nextCursor,
              index: nextCursor.index + 1,
              donors: [...donors.values()],
            };
          }
          cursor = nextCursor;
          continue loop;
        }
        case "details": {
          const remaining = cursor.donors.length - cursor.index;
          const batchSize = Math.min(
            PONTIAC_CHUNK_CONCURRENCY,
            remaining,
            maxPages - pagesProcessed,
          );
          const batchDonors = cursor.donors.slice(
            cursor.index,
            cursor.index + batchSize,
          );
          if (batchDonors.length !== batchSize)
            return yield* failure("detail checkpoint has no current donor");
          const fetchedBatch = yield* Effect.forEach(
            batchDonors,
            (donor) =>
              Effect.either(
                fetchPontiacDetail(donor.vehicleID, gate, deferHttp403),
              ).pipe(Effect.map((result) => ({ donor, result }))),
            { concurrency: PONTIAC_CHUNK_CONCURRENCY },
          );
          let nextCursor = cursor;
          for (const item of fetchedBatch) {
            if (item.result._tag === "Left") {
              cursor = nextCursor;
              const deferred = yield* Effect.fail(item.result.left).pipe(
                ProviderChunkClock.unlessDeferred(pagesProcessed > 0),
              );
              if (Option.isNone(deferred)) break loop;
              return deferred.value;
            }
            const donor = item.donor;
            const detail = item.result.right;
            const result =
              detail === null
                ? { status: "unavailable" as const }
                : yield* ingestionValidation({
                    try: () => transformPontiacRecord(donor, detail),
                    catch: (cause) =>
                      new PontiacProviderError({
                        operation: "donor " + donor.vehicleID,
                        cause,
                      }),
                  });
            const next = {
              ...nextCursor,
              index: nextCursor.index + 1,
              vins: [...nextCursor.vins],
              images: [...nextCursor.images],
            };
            const stock = detail?.stockID ?? donor.stockID ?? null;
            if (stock !== null) {
              if (
                next.donors.some(
                  (d) => d.vehicleID !== donor.vehicleID && d.stockID === stock,
                )
              )
                return yield* failure("different donors reuse stock " + stock);
              next.donors = next.donors.map((d) =>
                d.vehicleID === donor.vehicleID ? { ...d, stockID: stock } : d,
              );
            }
            accounting.recordsProcessed++;
            if (result.status === "unavailable") {
              next.excluded++;
              accounting.recordsExcluded++;
            } else {
              const vin =
                result.status === "available" ? result.vehicle.vin : result.vin;
              if (vin) {
                if (next.vins.includes(vin))
                  return yield* failure("different donor IDs reuse VIN " + vin);
                next.vins.push(vin);
              }
              if (result.status === "incomplete") {
                next.rejected++;
                accounting.recordsRejected++;
                if (vin) observedVins.add(vin);
              } else {
                const image = result.vehicle.imageUrl;
                if (image) {
                  if (next.images.includes(image))
                    return yield* failure(
                      "different donors reuse the same photo",
                    );
                  next.images.push(image);
                }
                next.emitted++;
              }
            }
            const terminal = next.index === next.donors.length;
            if (
              terminal &&
              (next.emitted === 0 ||
                next.rejected / (next.index - next.excluded) >
                  SourceValidationPolicy.maximumRejectionRatio)
            )
              return yield* failure(
                "failed completion quality guard: " +
                  next.emitted +
                  " complete, " +
                  next.rejected +
                  " rejected, " +
                  next.excluded +
                  " unavailable",
              );
            if (terminal) yield* assertRunFresh(nextCursor);
            if (result.status === "available") {
              yield* options.onBatch([result.vehicle]);
              count++;
            }
            pagesProcessed++;
            if (terminal) {
              cursor = { source: "pontiac", phase: "complete" };
              continue loop;
            }
            nextCursor = next;
          }
          cursor = nextCursor;
          continue loop;
        }
      }
      pagesProcessed++;
    }
    const checkpoint = PontiacCursorSchema.safeParse(cursor);
    if (!checkpoint.success)
      return yield* failure(
        "checkpoint exceeds bounded catalog limits or has inconsistent evidence: " +
          checkpoint.error.message,
      );
    return {
      source: "pontiac",
      status: cursor.phase === "complete" ? "complete" : "paused",
      cursor: checkpoint.data,
      count,
      pagesProcessed,
      accounting,
      observedVins: [...observedVins],
      warnings: accounting.recordsRejected
        ? [
            "Pontiac excluded incomplete donors; independently valid VINs supply presence evidence only.",
          ]
        : [],
      errors: [],
    } satisfies PontiacStreamResult;
  }).pipe(
    Effect.timeoutFail({
      duration: "3 minutes",
      onTimeout: () =>
        failure(
          "exceeded its three-minute chunk budget, retry the same cursor",
        ),
    }),
  );
}

export function streamPontiacInventory<E, R>(options: PontiacOptions<E, R>) {
  // Pace Pontiac at up to 4 req/s across 4 concurrent slots while preserving
  // mid-crawl 403/429/503 checkpoint deferrals if u-pullandsave.com throttles.
  return Effect.scoped(
    RateLimiter.make({ limit: 4, interval: "1000 millis" }).pipe(
      Effect.flatMap((gate) =>
        streamPontiacInventoryWithRequestGate(options, gate),
      ),
    ),
  );
}
