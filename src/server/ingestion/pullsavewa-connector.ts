import { ingestionValidation } from "./ingestion-validation";
import { Effect, RateLimiter } from "effect";
import {
  checkPullsavewaPhoto,
  fetchPullsavewaPage,
  PullsavewaProviderError,
  type PullsavewaPhotoCheckResult,
} from "./pullsavewa-client";
import {
  nextPullsavewaPhotoRetryAt,
  PullsavewaCursor,
  PullsavewaCursorSchema,
  pullsavewaPhotoKey,
  type PullsavewaPhotoCache,
  type PullsavewaPhotoCacheEntry,
} from "./pullsavewa-cursor";
import {
  parsePullsavewaPage,
  PULLSAVEWA_DISCLAIMER,
  validatePullsavewaSnapshot,
} from "./pullsavewa-parser";
import {
  transformPullsavewaRecord,
  type PullsavewaCanonicalVehicle,
} from "./pullsavewa-transform";
import {
  PULLSAVEWA_YARDS,
  validatePullsavewaHome,
  type PullsavewaYard,
} from "./pullsavewa-yard-metadata";
import type { ConnectorChunkResult } from "./connector-chunk";
import { inventoryVin } from "./inventory-vin";
import type { ProviderRequestGate } from "./provider-http-client";
import { SourceValidationPolicy } from "./source-validation";

export const PULLSAVEWA_MAX_PHOTO_CHECKS_PER_CHUNK = 200;
const PULLSAVEWA_PHOTO_CONCURRENCY = 4;
const PULLSAVEWA_MAX_CONSECUTIVE_TRANSIENT_PHOTO_ERRORS = 5;

interface PullsavewaOptions<E, R> {
  startCursor?: PullsavewaCursor;
  previousCursor?: unknown;
  maxPages?: number;
  maxPhotoChecksPerChunk?: number;
  now?: () => number;
  checkPhoto?: (url: string) => Effect.Effect<PullsavewaPhotoCheckResult>;
  onBatch: (
    vehicles: PullsavewaCanonicalVehicle[],
  ) => Effect.Effect<void, E, R>;
  onYards?: (yards: PullsavewaYard[]) => Effect.Effect<void, E, R>;
}
export type PullsavewaStreamResult = ConnectorChunkResult<
  "pullsavewa",
  PullsavewaCursor
>;

function extractPreviousPhotoCache(
  previousCursor: unknown,
): Record<string, PullsavewaPhotoCacheEntry> {
  const parsed = PullsavewaCursorSchema.safeParse(previousCursor);
  if (!parsed.success || parsed.data.phase !== "complete") return {};
  return { ...(parsed.data.photoCache ?? {}) };
}

function prunePhotoCache(
  photoCache: Readonly<Record<string, PullsavewaPhotoCacheEntry>>,
  activePhotoKeys: ReadonlySet<string>,
): PullsavewaPhotoCache {
  const pruned: Record<string, PullsavewaPhotoCacheEntry> = {};
  for (const key of activePhotoKeys) {
    const entry = photoCache[key];
    if (entry !== undefined) pruned[key] = entry;
  }
  return pruned;
}

function resolvePullsavewaBatchPhotos(
  vehicles: readonly PullsavewaCanonicalVehicle[],
  yardCode: PullsavewaYard["code"],
  photoCache: Record<string, PullsavewaPhotoCacheEntry>,
  nowMs: number,
  maxChecks: number,
  checkPhoto: (url: string) => Effect.Effect<PullsavewaPhotoCheckResult>,
) {
  return Effect.gen(function* () {
    const resolvedNow: PullsavewaCanonicalVehicle[] = [];
    const toCheck: PullsavewaCanonicalVehicle[] = [];
    const remainingPending: PullsavewaCanonicalVehicle[] = [];
    const urlsToProbe: string[] = [];
    const scheduledKeys = new Set<string>();

    for (const vehicle of vehicles) {
      if (vehicle.imageUrl === null) {
        resolvedNow.push(vehicle);
        continue;
      }
      const key = pullsavewaPhotoKey(vehicle.imageUrl);
      if (key === null) {
        resolvedNow.push({ ...vehicle, imageUrl: null });
        continue;
      }
      const cached = photoCache[key];
      if (cached === "ok") {
        resolvedNow.push(vehicle);
        continue;
      }
      if (cached !== undefined && nowMs < cached.retryAfter) {
        resolvedNow.push({ ...vehicle, imageUrl: null });
        continue;
      }
      if (scheduledKeys.has(key) || scheduledKeys.size < maxChecks) {
        if (!scheduledKeys.has(key)) {
          scheduledKeys.add(key);
          urlsToProbe.push(vehicle.imageUrl);
        }
        toCheck.push(vehicle);
      } else {
        remainingPending.push(vehicle);
      }
    }

    if (urlsToProbe.length > 0) {
      const outcomes = new Map<string, boolean>();
      let consecutiveTransient = 0;
      yield* Effect.forEach(
        urlsToProbe,
        (url) =>
          Effect.gen(function* () {
            const result = yield* checkPhoto(url);
            if (result.kind === "blocked") {
              return yield* new PullsavewaProviderError({
                operation: yardCode + " photo check",
                cause: new Error(
                  `Photo host refused verification with HTTP ${result.status}`,
                ),
              });
            }
            if (result.kind === "transient") {
              consecutiveTransient += 1;
              if (
                consecutiveTransient >=
                PULLSAVEWA_MAX_CONSECUTIVE_TRANSIENT_PHOTO_ERRORS
              ) {
                return yield* new PullsavewaProviderError({
                  operation: yardCode + " photo check",
                  cause: new Error(
                    `Photo host failed ${consecutiveTransient} consecutive checks (${result.detail})`,
                  ),
                });
              }
              outcomes.set(url, false);
              return;
            }
            consecutiveTransient = 0;
            const key = pullsavewaPhotoKey(url);
            if (result.kind === "ok") {
              if (key !== null) photoCache[key] = "ok";
              outcomes.set(url, true);
            } else {
              if (key !== null) {
                const previous = photoCache[key];
                const misses =
                  previous !== undefined && previous !== "ok"
                    ? previous.misses + 1
                    : 1;
                photoCache[key] = {
                  misses,
                  retryAfter: nextPullsavewaPhotoRetryAt(misses, nowMs),
                };
              }
              outcomes.set(url, false);
            }
          }),
        { concurrency: PULLSAVEWA_PHOTO_CONCURRENCY },
      );

      for (const vehicle of toCheck) {
        const keep =
          vehicle.imageUrl !== null && outcomes.get(vehicle.imageUrl) === true;
        resolvedNow.push(keep ? vehicle : { ...vehicle, imageUrl: null });
      }
    }

    return { readyVehicles: resolvedNow, remainingPending };
  });
}

export function streamPullsavewaInventoryWithRequestGate<E, R>(
  options: PullsavewaOptions<E, R>,
  gate: ProviderRequestGate,
) {
  return Effect.gen(function* () {
    const parsed = PullsavewaCursorSchema.safeParse(
      options.startCursor ?? PullsavewaCursor.initial,
    );
    const maxPages = options.maxPages ?? 1;
    const maxPhotoChecks =
      options.maxPhotoChecksPerChunk ?? PULLSAVEWA_MAX_PHOTO_CHECKS_PER_CHUNK;
    if (
      !parsed.success ||
      !Number.isSafeInteger(maxPages) ||
      maxPages < 1 ||
      maxPages > 32 ||
      !Number.isSafeInteger(maxPhotoChecks) ||
      maxPhotoChecks < 1
    )
      return yield* new PullsavewaProviderError({
        operation: "checkpoint",
        cause:
          "Invalid cursor or yard snapshot budget; use a validated cursor and a 1-32 budget",
      });
    const cursor = parsed.data;
    const nowMs = (options.now ?? Date.now)();
    const checkPhoto =
      options.checkPhoto ?? ((url: string) => checkPullsavewaPhoto(url));
    const summary: PullsavewaStreamResult = {
      source: "pullsavewa",
      status: "complete",
      cursor: { source: "pullsavewa", phase: "complete" },
      count: 0,
      pagesProcessed: 0,
      errors: [],
      warnings: [],
      observedVins: [],
      accounting: {
        recordsProcessed: 0,
        recordsExcluded: 0,
        recordsRejected: 0,
        duplicateVehicles: 0,
      },
    };
    if (cursor.phase === "complete") {
      summary.cursor = cursor;
      return summary;
    }

    const photoCache: Record<string, PullsavewaPhotoCacheEntry> =
      cursor.phase === "start"
        ? extractPreviousPhotoCache(options.previousCursor)
        : cursor.phase === "checking"
          ? { ...cursor.photoCache }
          : { ...(cursor.photoCache ?? {}) };
    const activePhotoKeys = new Set<string>(
      cursor.phase === "checking"
        ? cursor.activePhotoKeys
        : cursor.phase === "yards"
          ? (cursor.activePhotoKeys ?? [])
          : [],
    );
    const seen = new Set(
      cursor.phase === "checking" || cursor.phase === "yards"
        ? cursor.vins
        : [],
    );

    let start = cursor.phase === "yards" ? cursor.nextYard : 0;
    if (cursor.phase === "checking") {
      const yard = PULLSAVEWA_YARDS[cursor.yardIndex];
      const resolved = yield* resolvePullsavewaBatchPhotos(
        cursor.pendingVehicles,
        yard.code,
        photoCache,
        nowMs,
        maxPhotoChecks,
        checkPhoto,
      );
      if (resolved.readyVehicles.length > 0) {
        yield* options.onBatch(resolved.readyVehicles);
      }
      summary.count += resolved.readyVehicles.length;
      summary.pagesProcessed++;
      if (resolved.remainingPending.length > 0) {
        summary.cursor = {
          source: "pullsavewa",
          phase: "checking",
          yardIndex: cursor.yardIndex,
          processed: cursor.processed,
          emitted: cursor.emitted,
          rejected: cursor.rejected,
          vins: [...seen],
          pendingVehicles: resolved.remainingPending,
          photoCache,
          activePhotoKeys: [...activePhotoKeys],
        };
        summary.status = "paused";
        return summary;
      }
      if (cursor.yardIndex === 0) {
        summary.cursor = {
          source: "pullsavewa",
          phase: "yards",
          nextYard: 1,
          processed: cursor.processed,
          emitted: cursor.emitted,
          rejected: cursor.rejected,
          vins: [...seen],
          photoCache,
          activePhotoKeys: [...activePhotoKeys],
        };
        summary.status = "paused";
        start = 1;
      } else {
        summary.cursor = {
          source: "pullsavewa",
          phase: "complete",
          photoCache: prunePhotoCache(photoCache, activePhotoKeys),
        };
        summary.status = "complete";
        return summary;
      }
    }

    for (
      let index = start;
      index < PULLSAVEWA_YARDS.length && summary.pagesProcessed < maxPages;
      index++
    ) {
      const yard = PULLSAVEWA_YARDS[index];
      if (!yard)
        return yield* new PullsavewaProviderError({
          operation: "yard lookup",
          cause: "Unknown verified yard index " + index,
        });
      const home = yield* fetchPullsavewaPage(yard, yard.websiteUrl, gate);
      yield* ingestionValidation({
        try: () => validatePullsavewaHome(home, yard),
        catch: (cause) =>
          new PullsavewaProviderError({
            operation: yard.code + " ownership",
            cause,
          }),
      });
      const firstHtml = yield* fetchPullsavewaPage(
        yard,
        yard.inventoryUrl,
        gate,
      );
      const first = yield* ingestionValidation({
        try: () => parsePullsavewaPage(firstHtml, yard, "first"),
        catch: (cause) =>
          new PullsavewaProviderError({
            operation: yard.code + " native scope",
            cause,
          }),
      });
      const allHtml = yield* fetchPullsavewaPage(
        yard,
        yard.inventoryUrl + "?recperpage=ALL",
        gate,
      );
      const lastHtml = first.terminalUrl
        ? yield* fetchPullsavewaPage(yard, first.terminalUrl, gate)
        : firstHtml;
      const snapshot = yield* ingestionValidation({
        try: () => {
          const all = parsePullsavewaPage(allHtml, yard, "all");
          const last = parsePullsavewaPage(lastHtml, yard, "last");
          const records = validatePullsavewaSnapshot(first, all, last);
          const vehicles: PullsavewaCanonicalVehicle[] = [];
          const observedVins: string[] = [];
          let rejected = 0;
          for (const record of records) {
            const vin = inventoryVin(record.vin, record.year);
            if (vin !== null && seen.has(vin))
              throw new Error(
                "Duplicate native VIN/serial identity within or across Pull & Save yards",
              );
            if (vin !== null) seen.add(vin);
            const result = transformPullsavewaRecord(record, yard);
            if (result.status === "available") vehicles.push(result.vehicle);
            else {
              rejected++;
              if (result.vin !== null) observedVins.push(result.vin);
            }
          }
          if (
            !vehicles.length ||
            rejected / records.length >
              SourceValidationPolicy.maximumRejectionRatio
          )
            throw new Error(
              `Pull & Save ${yard.code} quality failed: ${rejected} rejected of ${records.length} rows; retain the per-yard 10% rejection limit`,
            );
          return {
            vehicles,
            observedVins,
            rejected,
            processed: records.length,
          };
        },
        catch: (cause) =>
          new PullsavewaProviderError({
            operation: yard.code + " complete catalog validation",
            cause,
          }),
      });
      for (const vehicle of snapshot.vehicles) {
        if (vehicle.imageUrl !== null) {
          const key = pullsavewaPhotoKey(vehicle.imageUrl);
          if (key !== null) activePhotoKeys.add(key);
        }
      }
      const resolved = yield* resolvePullsavewaBatchPhotos(
        snapshot.vehicles,
        yard.code,
        photoCache,
        nowMs,
        maxPhotoChecks,
        checkPhoto,
      );
      if (options.onYards) yield* options.onYards([yard]);
      if (resolved.readyVehicles.length > 0) {
        yield* options.onBatch(resolved.readyVehicles);
      }
      summary.count += resolved.readyVehicles.length;
      summary.pagesProcessed++;
      summary.observedVins?.push(...snapshot.observedVins);
      if (summary.accounting) {
        summary.accounting.recordsProcessed += snapshot.processed;
        summary.accounting.recordsRejected += snapshot.rejected;
      }
      summary.warnings = [
        ...new Set([
          ...(summary.warnings ?? []),
          PULLSAVEWA_DISCLAIMER,
          ...(snapshot.rejected
            ? [
                `Pull & Save ${yard.code} rejected ${snapshot.rejected} incomplete donors; valid rejected identities supply presence evidence only.`,
              ]
            : []),
        ]),
      ];
      if (resolved.remainingPending.length > 0) {
        summary.cursor = {
          source: "pullsavewa",
          phase: "checking",
          yardIndex: index === 0 ? 0 : 1,
          processed: snapshot.processed,
          emitted: snapshot.vehicles.length,
          rejected: snapshot.rejected,
          vins: [...seen],
          pendingVehicles: resolved.remainingPending,
          photoCache,
          activePhotoKeys: [...activePhotoKeys],
        };
        summary.status = "paused";
        break;
      }
      summary.cursor =
        index === 0
          ? {
              source: "pullsavewa",
              phase: "yards",
              nextYard: 1,
              processed: snapshot.processed,
              emitted: snapshot.vehicles.length,
              rejected: snapshot.rejected,
              vins: [...seen],
              photoCache,
              activePhotoKeys: [...activePhotoKeys],
            }
          : {
              source: "pullsavewa",
              phase: "complete",
              photoCache: prunePhotoCache(photoCache, activePhotoKeys),
            };
      summary.status =
        summary.cursor.phase === "complete" ? "complete" : "paused";
    }
    return summary;
  }).pipe(
    Effect.timeoutFail({
      duration: "3 minutes",
      onTimeout: () =>
        new PullsavewaProviderError({
          operation: "catalog budget",
          cause:
            "Three-minute crawl limit exceeded; no advanced checkpoint returned",
        }),
    }),
  );
}

export function streamPullsavewaInventory<E, R>(
  options: PullsavewaOptions<E, R>,
) {
  return Effect.scoped(
    Effect.all([
      RateLimiter.make({ limit: 1, interval: "1600 millis" }),
      RateLimiter.make({ limit: 1, interval: "125 millis" }),
    ]).pipe(
      Effect.flatMap(([gate, photoGate]) =>
        streamPullsavewaInventoryWithRequestGate(
          {
            ...options,
            checkPhoto:
              options.checkPhoto ??
              ((url) => checkPullsavewaPhoto(url, photoGate)),
          },
          gate,
        ),
      ),
    ),
  );
}
