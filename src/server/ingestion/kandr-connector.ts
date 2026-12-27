import { Effect, RateLimiter } from "effect";
import type { ConnectorChunkAccounting } from "./connector-chunk";
import {
  KandrContract,
  KandrError,
  kandrBoundary,
  type KandrResult,
} from "./kandr-contract";
import {
  KandrCursor,
  KANDR_MAX_REQUESTS,
  KANDR_MAX_TOTAL_BYTES,
} from "./kandr-cursor";
import { KANDR_MAX_BODY_BYTES } from "./kandr-native";
import { KandrSnapshot, type KandrVehicle } from "./kandr-snapshot";
import {
  checkKandrPhoto,
  readKandrPage,
  type KandrPhotoCheckResult,
} from "./kandr-client";

const KANDR_PHOTO_CONCURRENCY = 4;
const KANDR_MAX_CONSECUTIVE_TRANSIENT_PHOTO_ERRORS = 5;

export interface KandrOptions<E, R> {
  contract: KandrContract;
  previousUniqueInventory: number | null;
  startCursor?: unknown;
  maxPages?: number;
  readPage: (url: string) => Effect.Effect<string, KandrError>;
  checkPhoto?: (url: string) => Effect.Effect<KandrPhotoCheckResult>;
  onBatch: (vehicles: KandrVehicle[]) => Effect.Effect<void, E, R>;
}
export interface KandrStreamResult {
  source: "kandr";
  status: "paused" | "complete";
  cursor: KandrCursor;
  count: number;
  pagesProcessed: number;
  errors: string[];
  warnings: string[];
  observedVins: string[];
  accounting: ConnectorChunkAccounting;
}
const unwrap = <T>(result: KandrResult<T>): Effect.Effect<T, KandrError> =>
  result.ok ? Effect.succeed(result.value) : Effect.fail(result.error);

function filterKandrPhotos(
  vehicles: readonly KandrVehicle[],
  checkPhoto: (url: string) => Effect.Effect<KandrPhotoCheckResult>,
): Effect.Effect<KandrVehicle[], KandrError> {
  return Effect.gen(function* () {
    const urls = [
      ...new Set(
        vehicles.flatMap((vehicle) =>
          vehicle.imageUrl !== null ? [vehicle.imageUrl] : [],
        ),
      ),
    ];
    if (urls.length === 0) return [...vehicles];
    const keep = new Map<string, boolean>();
    let consecutiveTransient = 0;
    yield* Effect.forEach(
      urls,
      (url) =>
        Effect.gen(function* () {
          const result = yield* checkPhoto(url);
          if (result.kind === "blocked") {
            return yield* Effect.fail(
              KandrError.create(
                "photo check",
                `Image host refused verification with HTTP ${result.status}`,
              ),
            );
          }
          if (result.kind === "transient") {
            consecutiveTransient += 1;
            if (
              consecutiveTransient >=
              KANDR_MAX_CONSECUTIVE_TRANSIENT_PHOTO_ERRORS
            ) {
              return yield* Effect.fail(
                KandrError.create(
                  "photo check",
                  `Image host failed ${consecutiveTransient} consecutive checks (${result.detail})`,
                ),
              );
            }
            keep.set(url, false);
            return;
          }
          consecutiveTransient = 0;
          keep.set(url, result.kind === "ok");
        }),
      { concurrency: KANDR_PHOTO_CONCURRENCY },
    );
    return vehicles.map((vehicle) =>
      vehicle.imageUrl !== null && keep.get(vehicle.imageUrl) === false
        ? { ...vehicle, imageUrl: null }
        : vehicle,
    );
  });
}

export function streamKandrInventory<E, R>(options: KandrOptions<E, R>) {
  return Effect.gen(function* () {
    const contract = yield* unwrap(KandrContract.parse(options.contract));
    const budget = options.maxPages ?? 8;
    if (
      !Number.isSafeInteger(budget) ||
      budget < 1 ||
      budget > 8 ||
      (options.previousUniqueInventory !== null &&
        (!Number.isSafeInteger(options.previousUniqueInventory) ||
          options.previousUniqueInventory < 0))
    )
      return yield* Effect.fail(
        KandrError.create(
          "run options",
          "Use 1 to 8 GETs per chunk and a nonnegative previous complete inventory count",
        ),
      );
    let cursor = yield* unwrap(
      options.startCursor === undefined
        ? KandrCursor.initial(contract)
        : typeof options.startCursor === "string"
          ? KandrCursor.fromWire(options.startCursor, contract)
          : KandrCursor.parse(options.startCursor, contract),
    );
    const summary: KandrStreamResult = {
      source: "kandr",
      status: "paused",
      cursor,
      count: 0,
      pagesProcessed: 0,
      errors: [],
      warnings: [],
      observedVins: [],
      accounting: {
        recordsProcessed: 0,
        recordsRejected: 0,
        recordsExcluded: 0,
        duplicateVehicles: 0,
      },
    };
    while (cursor.phase !== "complete") {
      const edge = KandrCursor.next(cursor);
      if (edge.kind === "ready") {
        const graph = yield* unwrap(KandrCursor.snapshotGraph(cursor));
        const snapshot = yield* unwrap(
          kandrBoundary("complete-source quality", () => {
            const snapshot = KandrSnapshot.create(graph.pages, graph.details);
            KandrSnapshot.validate(
              snapshot,
              contract.minimumUniqueInventory,
              options.previousUniqueInventory,
            );
            return snapshot;
          }),
        );
        const vehicles = options.checkPhoto
          ? yield* filterKandrPhotos(snapshot.vehicles, options.checkPhoto)
          : snapshot.vehicles;
        const complete = yield* unwrap(KandrCursor.complete(cursor, contract));
        // Publish terminal evidence only after the one closed, validated batch succeeds.
        yield* options.onBatch(vehicles);
        cursor = complete;
        summary.count = vehicles.length;
        summary.accounting = snapshot.accounting;
        summary.observedVins = snapshot.observedVins;
        summary.warnings = snapshot.rejects.length
          ? [
              "K&R retains native required/scope rejects and protects their valid VINs during reconciliation.",
            ]
          : [];
      } else {
        if (summary.pagesProcessed >= budget) break;
        if (
          cursor.requests >= KANDR_MAX_REQUESTS ||
          cursor.bytes > KANDR_MAX_TOTAL_BYTES - KANDR_MAX_BODY_BYTES
        )
          return yield* Effect.fail(
            KandrError.create(
              "whole-run budget",
              "The native graph is incomplete at the request or byte limit",
            ),
          );
        const raw = yield* options.readPage(edge.url);
        cursor = yield* unwrap(KandrCursor.advance(cursor, raw, contract));
        summary.pagesProcessed++;
      }
    }
    return {
      ...summary,
      cursor,
      status: cursor.phase === "complete" ? "complete" : "paused",
    } satisfies KandrStreamResult;
  }).pipe(
    Effect.timeoutFail({
      duration: "4 minutes",
      onTimeout: () =>
        KandrError.create(
          "chunk deadline",
          "Four-minute chunk deadline exceeded; retain the last validated checkpoint",
        ),
    }),
  );
}

/** Explicit live entry point only. This leaf does not register or enable K&R. */
export function streamKandrInventoryFromProvider<E, R>(
  options: Omit<KandrOptions<E, R>, "readPage" | "checkPhoto">,
) {
  return Effect.scoped(
    RateLimiter.make({ limit: 1, interval: "150 millis" }).pipe(
      Effect.flatMap((photoGate) =>
        streamKandrInventory({
          ...options,
          readPage: readKandrPage,
          checkPhoto: (url) => checkKandrPhoto(url, photoGate),
        }),
      ),
    ),
  );
}
