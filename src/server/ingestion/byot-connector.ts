import { CONTAINER_CHUNK_WALL_LIMIT_MS } from "@junkyard-index/inventory/chunk-limits";
import { Clock, Effect } from "effect";
import { BYOT_YARDS } from "./byot-configuration";
import {
  BYOT_CHUNK_REQUESTS,
  ByotCursor,
  byotQueryKey,
  BYOT_MAX_RUN_MS,
  BYOT_RUN_REQUESTS,
  byotRequestsSent,
  type ByotCursorState,
} from "./byot-cursor";
import {
  BYOT_ARRIVALS_URL,
  BYOT_QUERIES,
  byotSearchUrl,
} from "./byot-directory";
import {
  ByotResult,
  type ByotError,
  type ByotResult as Result,
} from "./byot-result";
import { parseByotResponse } from "./byot-parser";
import { byotSnapshot } from "./byot-snapshot";
import {
  BYOT_REQUEST_CONCURRENCY,
  BYOT_REQUEST_GAP_MS,
  BYOT_REQUEST_TIMEOUT_MS,
  readByotPage,
} from "./byot-client";
import type { ProviderChunkDeferral } from "./provider-chunk-clock";
import type { CanonicalVehicle } from "./types";
import type { Yard } from "~/lib/yard";
import type { ConnectorChunkResult } from "./connector-chunk";

export const BYOT_CHUNK_CONCURRENCY = BYOT_REQUEST_CONCURRENCY;

const unwrap = <T>(result: Result<T>) =>
  result.ok ? Effect.succeed(result.value) : Effect.fail(result.error);
export const BYOT_CHUNK_WORK_MS = CONTAINER_CHUNK_WALL_LIMIT_MS;
/** Time the final chunk keeps for building, validating and emitting the
 * day's snapshot after its last search. */
const SNAPSHOT_RESERVE_MS = 20_000;
/** A chunk starts another request only while that request, at its full
 * deadline plus pacing gap, and the snapshot still fit in the chunk. */
const REQUEST_START_WINDOW_MS =
  BYOT_CHUNK_WORK_MS -
  BYOT_REQUEST_TIMEOUT_MS -
  BYOT_REQUEST_GAP_MS -
  SNAPSHOT_RESERVE_MS;
export interface ByotOptions<E, R> {
  startCursor?: unknown;
  /** Only the prior accepted, search-published terminal cursor can seed a new run. */
  previousCursor?: ByotCursor | null;
  /** The last checkpoint of the newest finished attempt, when it failed. A
   * new run continues it when `ByotCursor.resume` allows. */
  failedAttemptCursor?: string | null;
  now?: number;
  maxPages?: number;
  readPage: (
    url: string,
    code: string,
  ) => Effect.Effect<string, ByotError | ProviderChunkDeferral>;
  onBatch: (vehicles: CanonicalVehicle[]) => Effect.Effect<void, E, R>;
  onYards?: (yards: Yard[]) => Effect.Effect<void, E, R>;
}
export interface ByotStreamResult extends Omit<
  ConnectorChunkResult<"byot", ByotCursor>,
  "status"
> {
  status: "paused" | "complete";
}

export function streamByotInventory<E, R>(
  options: ByotOptions<E, R>,
): Effect.Effect<ByotStreamResult, ByotError | ProviderChunkDeferral | E, R> {
  return Effect.gen(function* () {
    const budget = options.maxPages ?? BYOT_CHUNK_REQUESTS;
    if (!Number.isInteger(budget) || budget < 1 || budget > BYOT_CHUNK_REQUESTS)
      return yield* Effect.fail(
        ByotResult.error(
          "request budget",
          `Received ${budget}; use an integer from 1 to ${BYOT_CHUNK_REQUESTS}. No request was sent`,
        ),
      );
    const chunkStartedAt = yield* Clock.currentTimeMillis;
    let cursor = yield* unwrap(
      ByotCursor.parse(options.startCursor ?? ByotCursor.initial()),
    );
    const now = options.now ?? Date.now();
    if (cursor.phase === "initial") {
      const previous = options.previousCursor
        ? yield* unwrap(ByotCursor.parse(options.previousCursor))
        : null;
      const resumption = options.failedAttemptCursor
        ? ByotCursor.resume(options.failedAttemptCursor, previous, now)
        : null;
      if (resumption?.kind === "fresh")
        yield* Effect.logWarning(resumption.reason);
      cursor =
        resumption?.kind === "resume"
          ? resumption.cursor
          : yield* unwrap(ByotCursor.begin(previous, now));
    }
    if ("startedAt" in cursor && cursor.startedAt - now > 5 * 60_000)
      return yield* Effect.fail(
        ByotResult.error(
          "daily run deadline",
          "Run start timestamp is more than 5 minutes in the future, so this checkpoint cannot be trusted. Published inventory is unchanged; the next attempt starts a fresh sweep from the latest publication",
        ),
      );
    if ("startedAt" in cursor && now - cursor.startedAt > BYOT_MAX_RUN_MS)
      return yield* Effect.fail(
        ByotResult.error(
          "daily run deadline",
          `${BYOT_MAX_RUN_MS / 3_600_000}-hour limit exceeded, so this run's search evidence is too old to publish. Published inventory is unchanged; the next attempt starts a fresh sweep from the latest publication`,
        ),
      );
    if (
      (cursor.phase === "arrivals" || cursor.phase === "search") &&
      cursor.paceFrom?.workMs !== undefined
    ) {
      // Fail before sending when this attempt's observed active request pace
      // (excluding idle scheduler wait between chunks) cannot finish the sweep
      // inside the run limit.
      const sent = byotRequestsSent(cursor);
      const measured = sent - cursor.paceFrom.sent;
      if (measured >= BYOT_CHUNK_REQUESTS) {
        const pace = cursor.paceFrom.workMs / measured;
        const remaining = BYOT_RUN_REQUESTS - sent;
        const finish = now + remaining * pace;
        if (finish - cursor.startedAt > BYOT_MAX_RUN_MS)
          return yield* Effect.fail(
            ByotResult.error(
              "daily run deadline",
              `At this attempt's observed ${(pace / 1_000).toFixed(1)} s per request (active request time), its ${remaining} remaining requests would end at about ${new Date(finish).toISOString()}, after the ${BYOT_MAX_RUN_MS / 3_600_000}-hour limit for evidence from ${new Date(cursor.startedAt).toISOString()}. No request was sent in this chunk; published inventory is unchanged and the checkpoint after ${sent} requests is kept. Check BYOT response times before the next attempt`,
            ),
          );
      }
    }
    // Requests advance one working state, which the chunk seals and
    // validates once at the end. After a request has succeeded, a failed one
    // ends the chunk with the work before it, so a step retry does not resend
    // it; the next chunk sends the failed request first and fails if it fails
    // again.
    let state: ByotCursorState = cursor;
    let pagesProcessed = 0;
    let chunkWorkMs = 0;
    const sentBeforeChunk =
      cursor.phase === "arrivals" || cursor.phase === "search"
        ? byotRequestsSent(cursor)
        : 0;
    const read = (
      url: string,
      code: string,
      kind: "arrivals" | "search",
      context: string,
    ) =>
      Effect.either(
        options
          .readPage(url, code)
          .pipe(
            Effect.flatMap((raw) =>
              unwrap(parseByotResponse(raw, kind, context)),
            ),
          ),
      );
    // Logs a failure that ends the chunk early, since the chunk itself
    // succeeds and leaves no other trace of it.
    const pauseAfter = (
      request: string,
      error: ByotError | ProviderChunkDeferral,
    ) =>
      Effect.logWarning(
        `BYOT ${request} request failed after ${pagesProcessed} succeeded in this chunk (${error.message}); keeping their checkpoint and pausing, so the next chunk sends this request first and fails the run if it fails again.`,
      );
    while (
      state.phase !== "ready" &&
      state.phase !== "complete" &&
      pagesProcessed < budget
    ) {
      if (
        pagesProcessed > 0 &&
        (yield* Clock.currentTimeMillis) - chunkStartedAt >
          REQUEST_START_WINDOW_MS
      )
        break;
      if (state.phase === "initial")
        return yield* Effect.fail(
          ByotResult.error("checkpoint", "Run did not initialize"),
        );
      if (state.phase === "arrivals") {
        const remaining = BYOT_YARDS.length - state.feeds.length;
        const batchSize = Math.min(
          BYOT_CHUNK_CONCURRENCY,
          remaining,
          budget - pagesProcessed,
        );
        const batchYards = BYOT_YARDS.slice(
          state.feeds.length,
          state.feeds.length + batchSize,
        );
        if (batchYards.length !== batchSize)
          return yield* Effect.fail(
            ByotResult.error(
              "yard control",
              "Arrival index is outside the native location list",
            ),
          );
        const batchStartedAt = yield* Clock.currentTimeMillis;
        const fetchedBatch = yield* Effect.forEach(
          batchYards,
          (yard) =>
            Effect.gen(function* () {
              const result = yield* read(
                BYOT_ARRIVALS_URL,
                yard.code,
                "arrivals",
                yard.code,
              );
              const finishedAt = yield* Clock.currentTimeMillis;
              return { yard, result, finishedAt };
            }),
          { concurrency: BYOT_CHUNK_CONCURRENCY },
        );
        const batchEndedAt = yield* Clock.currentTimeMillis;
        let lastSucceededAt = batchStartedAt;
        let failed: {
          readonly yardCode: string;
          readonly error: ByotError | ProviderChunkDeferral;
        } | null = null;
        let committed = 0;
        const feeds = [...state.feeds];
        for (const item of fetchedBatch) {
          if (item.result._tag === "Left") {
            failed = { yardCode: item.yard.code, error: item.result.left };
            break;
          }
          feeds.push(item.result.right);
          committed++;
          pagesProcessed++;
          if (item.finishedAt > lastSucceededAt)
            lastSucceededAt = item.finishedAt;
        }
        if (committed > 0) {
          chunkWorkMs += Math.max(
            0,
            Math.round(
              (failed === null ? batchEndedAt : lastSucceededAt) -
                batchStartedAt,
            ),
          );
          state =
            feeds.length === BYOT_YARDS.length
              ? { ...state, phase: "search", feeds, progress: 0 }
              : { ...state, feeds };
        }
        if (failed !== null) {
          if (pagesProcessed > 0) {
            yield* pauseAfter(`${failed.yardCode} arrivals`, failed.error);
            break;
          }
          return yield* Effect.fail(failed.error);
        }
      } else {
        const totalSearch = BYOT_QUERIES.length * BYOT_YARDS.length;
        const remaining = totalSearch - state.progress;
        const batchSize = Math.min(
          BYOT_CHUNK_CONCURRENCY,
          remaining,
          budget - pagesProcessed,
        );
        const slots: Array<{
          readonly progress: number;
          readonly yardIndex: number;
          readonly yardCode: string;
          readonly index: number;
        }> = [];
        for (let offset = 0; offset < batchSize; offset++) {
          const progress = state.progress + offset;
          const yardIndex = progress % BYOT_YARDS.length;
          const yard = BYOT_YARDS[yardIndex];
          if (!yard)
            return yield* Effect.fail(
              ByotResult.error(
                "yard control",
                "Search index is outside the native location list",
              ),
            );
          const index =
            (state.sweepStart + Math.floor(progress / BYOT_YARDS.length)) %
            BYOT_QUERIES.length;
          slots.push({ progress, yardIndex, yardCode: yard.code, index });
        }
        const batchStartedAt = yield* Clock.currentTimeMillis;
        const fetchedBatch = yield* Effect.forEach(
          slots,
          (slot) =>
            Effect.gen(function* () {
              const result = yield* read(
                byotSearchUrl(slot.yardCode, slot.index),
                slot.yardCode,
                "search",
                `${slot.yardCode} query ${slot.index}`,
              );
              const finishedAt = yield* Clock.currentTimeMillis;
              return { slot, result, finishedAt };
            }),
          { concurrency: BYOT_CHUNK_CONCURRENCY },
        );
        const batchEndedAt = yield* Clock.currentTimeMillis;
        let lastSucceededAt = batchStartedAt;
        let failed: {
          readonly yardCode: string;
          readonly index: number;
          readonly error: ByotError | ProviderChunkDeferral;
        } | null = null;
        let committed = 0;
        const startedAt = state.startedAt;
        let cache = state.cache;
        let progress = state.progress;
        for (const item of fetchedBatch) {
          if (item.result._tag === "Left") {
            failed = {
              yardCode: item.slot.yardCode,
              index: item.slot.index,
              error: item.result.left,
            };
            break;
          }
          const query = byotQueryKey(item.slot.index);
          const records = item.result.right;
          cache = cache.map((entries, i) =>
            i === item.slot.yardIndex
              ? [
                  ...entries.filter((entry) => entry.query !== query),
                  { query, checkedAt: startedAt, records },
                ]
              : entries,
          );
          progress = item.slot.progress + 1;
          committed++;
          pagesProcessed++;
          if (item.finishedAt > lastSucceededAt)
            lastSucceededAt = item.finishedAt;
        }
        if (committed > 0) {
          chunkWorkMs += Math.max(
            0,
            Math.round(
              (failed === null ? batchEndedAt : lastSucceededAt) -
                batchStartedAt,
            ),
          );
          const { progress: priorProgress, ...rest } = state;
          void priorProgress;
          state =
            progress === totalSearch
              ? { ...rest, phase: "ready", cache }
              : { ...rest, phase: "search", cache, progress };
        }
        if (failed !== null) {
          if (pagesProcessed > 0) {
            yield* pauseAfter(
              `${failed.yardCode} query ${failed.index} search`,
              failed.error,
            );
            break;
          }
          return yield* Effect.fail(failed.error);
        }
      }
    }
    if (pagesProcessed > 0) {
      if (
        state.phase === "arrivals" ||
        state.phase === "search" ||
        state.phase === "ready"
      ) {
        state = {
          ...state,
          paceFrom:
            state.paceFrom?.workMs !== undefined
              ? {
                  ...state.paceFrom,
                  workMs: state.paceFrom.workMs + chunkWorkMs,
                }
              : {
                  at: Math.max(state.startedAt, Math.trunc(now)),
                  sent: sentBeforeChunk,
                  workMs: chunkWorkMs,
                },
        };
      }
      cursor = yield* unwrap(ByotCursor.checkpoint(state));
    }
    if (cursor.phase !== "ready")
      return {
        source: "byot",
        status: cursor.phase === "complete" ? "complete" : "paused",
        cursor,
        count: 0,
        pagesProcessed,
        errors: [],
        accounting: {
          recordsProcessed: 0,
          recordsRejected: 0,
          recordsExcluded: 0,
          duplicateVehicles: 0,
        },
      } satisfies ConnectorChunkResult<"byot", ByotCursor>;
    const snapshot = byotSnapshot(
      cursor.feeds,
      cursor.cache,
      cursor.previousCounts,
    );
    yield* unwrap(snapshot.validation);
    const complete = yield* unwrap(
      ByotCursor.checkpoint({
        source: "byot",
        version: 1,
        scope: cursor.scope,
        directory: cursor.directory,
        phase: "complete",
        // Evidence uses a stable run observation epoch, including resumed chunks.
        completedAt: cursor.startedAt,
        // A full sweep ends where it began.
        nextOffset: cursor.sweepStart,
        cache: cursor.cache,
        yardCounts: snapshot.yardCounts,
      }),
    );
    if (options.onYards)
      yield* options.onYards(BYOT_YARDS.map((yard) => ({ ...yard })));
    yield* options.onBatch(snapshot.vehicles);
    return {
      source: "byot",
      status: "complete",
      cursor: complete,
      count: snapshot.vehicles.length,
      pagesProcessed,
      errors: [],
      accounting: snapshot.accounting,
      observedVins: snapshot.observedVins,
    } satisfies ConnectorChunkResult<"byot", ByotCursor>;
  }).pipe(
    Effect.timeoutFail({
      duration: BYOT_CHUNK_WORK_MS,
      onTimeout: () =>
        ByotResult.error(
          "chunk deadline",
          `${BYOT_CHUNK_WORK_MS / 60_000}-minute chunk limit exceeded. Nothing from this chunk was kept; the input checkpoint and published inventory are unchanged, and a retry resumes from that checkpoint`,
        ),
    }),
  );
}
export function streamByotInventoryFromProvider<E, R>(
  options: Omit<ByotOptions<E, R>, "readPage">,
) {
  return streamByotInventory({ ...options, readPage: readByotPage });
}
