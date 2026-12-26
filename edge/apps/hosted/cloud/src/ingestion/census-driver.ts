import { createHash } from "node:crypto";
import type { IngestionSource } from "@junkyard-index/inventory/source";
import { Cause, Clock, Effect, Exit, Option, Result, Schema } from "effect";
import { isSqlError, type SqlError } from "effect/sql/SqlError";
import {
  censusPartDigest,
  openSourceCensus,
  publishSourceCensus,
  previousSourceCensus,
  readSourceCensusPlan,
  scopedSourcePrior,
  stageSourceCensusPart,
} from "../publication/source.ts";
import type {
  CensusIdentity,
  CensusPart,
  CensusPlan,
  CensusVehicle,
  CensusYard,
} from "../publication/contracts.ts";
import {
  type ChunkRequest,
  IngestionDay,
  type KernelUsageEvent,
  type SourceRunOutcome,
  UNPLACED_LOCATION,
} from "./contracts.ts";
import {
  type HandoffSnapshot,
  isR2CheckpointStatePath,
  kernelUsageMonth,
  type ProgressCheckpoint,
  type TerminalCursorRecord,
} from "./handoff-store.ts";
import { METERED_KERNEL_SOURCES } from "./source-context.ts";
import { createRunDiagnosticCollector, type RunDiagnostics } from "./run-diagnostics.ts";
import { activePauseSources, readPausedSources } from "../source-pause.ts";
import type { ChunkRunner } from "./container-client.ts";
import {
  listKnownSourceYards,
  publishedRunForDay,
  recordAttemptStop,
  recordAttemptPublished,
  recordAttemptStart,
  syncDayPublished,
} from "./day-store.ts";
import {
  CHECKPOINT_RESUME_ERROR,
  CONTAINER_UNAVAILABLE_COOLDOWN_MS,
  formatCheckpointCooldownError,
  formatContainerUnavailableCooldownError,
  isCheckpointResumeError,
  MAX_ATTEMPTS_PER_DAY,
  MAX_CHECKPOINT_ATTEMPTS_PER_DAY,
  MAX_CONTAINER_UNAVAILABLE_DEFERRALS,
  parseContainerUnavailableDeferrals,
} from "./schedule.ts";
import type { ProviderReportState } from "./better-stack-providers.ts";

export interface ProgressCheckpointStore {
  readonly load: (
    day: typeof IngestionDay.Type,
    source: IngestionSource,
  ) => Effect.Effect<ProgressCheckpoint | null>;
  readonly save: (checkpoint: ProgressCheckpoint) => Effect.Effect<void>;
  readonly clear: (day: typeof IngestionDay.Type, source: IngestionSource) => Effect.Effect<void>;
}

export interface CheckpointStateStore {
  readonly load: (path: string) => Effect.Effect<string | null>;
  readonly save: (path: string, packed: string) => Effect.Effect<void, unknown>;
}

export interface KernelUsageLedgerStore {
  readonly load: (
    source: IngestionSource,
    month: string,
  ) => Effect.Effect<readonly KernelUsageEvent[]>;
  readonly merge: (
    source: IngestionSource,
    month: string,
    events: readonly KernelUsageEvent[],
  ) => Effect.Effect<void>;
}

const CursorStatePath = Schema.Struct({
  statePath: Schema.String,
});

const decodeCursorStatePath = Schema.decodeUnknownOption(CursorStatePath);
const isString = Schema.is(Schema.String);

function extractR2StatePath(cursorValue: ProgressCheckpoint["cursor"]): string | undefined {
  const decoded = decodeCursorStatePath(cursorValue);

  if (Option.isNone(decoded)) return undefined;

  return isR2CheckpointStatePath(decoded.value.statePath) ? decoded.value.statePath : undefined;
}

const MAX_VEHICLES_PER_PART = 1000;
const MAX_CHUNKS_PER_RUN = 250;
const MAX_BATCH_CONTINUATION_SLICES = 100;
const MID_CRAWL_HTTP_403_RE = /\b(?:HTTP\s*403|received\s+(?:HTTP\s*)?403)\b/iu;
const MAX_CONSECUTIVE_ZERO_PROGRESS_COOLDOWNS = 4;

function closureDigest(params: {
  readonly source: IngestionSource;
  readonly day: typeof IngestionDay.Type;
  readonly runId: string;
  readonly parts: readonly string[];
}): string {
  return createHash("sha256").update(JSON.stringify(params)).digest("hex");
}

function buildCensusParts(params: {
  readonly yards: readonly CensusYard[];
  readonly vehicles: readonly CensusVehicle[];
  readonly extraObserved: readonly { readonly vin: string; readonly locationCode: string }[];
  readonly raw: number;
  readonly processed: number;
  readonly rejected: number;
  readonly reportedDuplicates: number;
}): [CensusPart, ...CensusPart[]] {
  const parts: CensusPart[] = [];
  const totalSlices = Math.max(1, Math.ceil(params.vehicles.length / MAX_VEHICLES_PER_PART));

  const totalProcessed = Math.max(params.processed, params.vehicles.length + params.rejected);
  const totalRaw = Math.max(params.raw, totalProcessed);
  const extraProcessed = totalProcessed - params.vehicles.length;
  const extraRaw = totalRaw - totalProcessed;

  for (let ordinal = 0; ordinal < totalSlices; ordinal += 1) {
    const slice = params.vehicles.slice(
      ordinal * MAX_VEHICLES_PER_PART,
      (ordinal + 1) * MAX_VEHICLES_PER_PART,
    );

    const observedMap = new Map<string, { vin: string; locationCode: string }>();

    for (const vehicle of slice) {
      observedMap.set(`${vehicle.locationCode}\0${vehicle.vin}`, {
        vin: vehicle.vin,
        locationCode: vehicle.locationCode,
      });
    }

    if (ordinal === 0) {
      for (const obs of params.extraObserved) {
        observedMap.set(`${obs.locationCode}\0${obs.vin}`, {
          vin: obs.vin,
          locationCode: obs.locationCode,
        });
      }
    }

    const partProcessed = slice.length + (ordinal === 0 ? extraProcessed : 0);
    const partRaw = partProcessed + (ordinal === 0 ? extraRaw : 0);

    const basePart: CensusPart = {
      ordinal,
      yards: ordinal === 0 ? [...params.yards] : [],
      vehicles: [...slice],
      observed: [...observedMap.values()],
      raw: partRaw,
      processed: partProcessed,
      rejected: ordinal === 0 ? params.rejected : 0,
    };

    const part: CensusPart =
      ordinal === 0 && params.reportedDuplicates > 0
        ? { ...basePart, reportedDuplicates: params.reportedDuplicates }
        : basePart;

    parts.push(part);
  }

  const [first, ...rest] = parts;

  if (!first) throw new Error("Expected at least one census part.");

  return [first, ...rest];
}

export interface TerminalSourceFailure {
  readonly source: IngestionSource;
  readonly day: typeof IngestionDay.Type;
  readonly status: "held" | "rejected";
  readonly failedAttempts: number;
  readonly error: string;
}

const MAX_SINGLE_DAY_RESUME_CRAWL_AGE_MS = 24 * 60 * 60 * 1000;
const CRAWL_CLOCK_SKEW_TOLERANCE_MS = 5 * 60 * 1000;

const CursorWithStartedAt = Schema.Struct({
  startedAt: Schema.Int.check(
    Schema.isGreaterThan(0),
    Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
  ),
});

const decodeCursorWithStartedAt = Schema.decodeUnknownOption(CursorWithStartedAt);

function checkpointCrawlStartedAt(checkpoint: ProgressCheckpoint): number | undefined {
  if (checkpoint.crawlStartedAt !== undefined) return checkpoint.crawlStartedAt;

  const decoded = decodeCursorWithStartedAt(checkpoint.cursor);

  return Option.isSome(decoded) ? decoded.value.startedAt : undefined;
}

function isCrawlAgeExceeded(
  crawlStartedAt: number,
  nowMs: number,
  maxCrawlAgeMs: number | undefined,
): boolean {
  return (
    maxCrawlAgeMs !== undefined &&
    (crawlStartedAt - nowMs > CRAWL_CLOCK_SKEW_TOLERANCE_MS ||
      nowMs - crawlStartedAt > maxCrawlAgeMs)
  );
}

/** Moves the newest unfinished progress of the last `days` UTC days to `day`.
 * Discards checkpoints whose crawl age already exceeds `maxCrawlAgeMs` so
 * stale runs cleanly restart instead of carrying over. The earlier copy is
 * cleared only once the moved one reads back, so a failed write loses nothing,
 * and a later reset of `day` cannot bring it back. */
const adoptEarlierProgress = Effect.fnUntraced(function* (
  store: ProgressCheckpointStore,
  day: typeof IngestionDay.Type,
  source: IngestionSource,
  days: number,
  nowMs: number,
  maxCrawlAgeMs: number | undefined,
) {
  for (let back = 1; back <= days; back += 1) {
    const earlierDay = IngestionDay.make(
      new Date(Date.parse(day) - back * 86_400_000).toISOString().slice(0, 10),
    );

    const earlier = yield* store.load(earlierDay, source);

    if (!earlier || earlier.source !== source || earlier.pendingPublish) continue;

    const origin = checkpointCrawlStartedAt(earlier);

    if (origin !== undefined && isCrawlAgeExceeded(origin, nowMs, maxCrawlAgeMs)) {
      yield* Effect.logWarning(
        "Discarding expired carried-over ingestion checkpoint; restarting fresh",
        {
          source,
          day,
          earlierDay,
          crawlStartedAt: origin,
          ageMs: nowMs - origin,
          maxCrawlAgeMs,
        },
      );
      yield* store.clear(earlierDay, source);
      continue;
    }

    yield* store.save({ ...earlier, day });

    const moved = yield* store.load(day, source);

    if (moved) yield* store.clear(earlierDay, source);

    return moved;
  }

  return null;
});

export const runSourceDailyIngestion = Effect.fnUntraced(function* (params: {
  readonly source: IngestionSource;
  readonly day: typeof IngestionDay.Type;
  readonly runId: string;
  readonly runner: ChunkRunner;
  readonly maxChunks?: number;
  readonly deadlineMs?: number;
  readonly progressStore?: ProgressCheckpointStore;
  readonly checkpointStateStore?: CheckpointStateStore;
  readonly kernelUsageStore?: KernelUsageLedgerStore;
  readonly loadSourceContext?: () => Effect.Effect<unknown>;
  /** Earlier UTC days whose unfinished progress this source may continue. Only
   * for a source whose own census deadline is longer than a day. */
  readonly resumeDays?: number;
  /** Maximum wall-clock age from crawl start allowed to resume or publish.
   * Defaults to 24 hours when `resumeDays === 1`. */
  readonly maxCrawlAgeMs?: number;
  readonly loadPreviousCursor?: () => Effect.Effect<unknown>;
  readonly onPublished?: (snapshot: HandoffSnapshot) => Effect.Effect<void>;
  /** Called after every accepted publish that has a cursor, deferred ones included. */
  readonly onTerminalCursor?: (record: TerminalCursorRecord) => Effect.Effect<void>;
  readonly onDiagnostics?: (diagnostics: RunDiagnostics) => Effect.Effect<void, unknown>;
  readonly onProviderStatus?: (state: ProviderReportState) => Effect.Effect<void>;
  readonly onTerminalFailure?: (failure: TerminalSourceFailure) => Effect.Effect<void>;
}) {
  const {
    source,
    day,
    runId,
    runner,
    deadlineMs,
    progressStore,
    checkpointStateStore,
    kernelUsageStore,
  } = params;

  const maxChunks = params.maxChunks ?? MAX_CHUNKS_PER_RUN;
  const resumeDays = params.resumeDays ?? 0;

  const maxCrawlAgeMs =
    params.maxCrawlAgeMs ?? (resumeDays === 1 ? MAX_SINGLE_DAY_RESUME_CRAWL_AGE_MS : undefined);

  const startedAt = yield* Clock.currentTimeMillis;

  if (new Date(startedAt).toISOString().slice(0, 10) !== day)
    return { source, day, runId, status: "not_due" } satisfies SourceRunOutcome;

  const paused = yield* readPausedSources(startedAt);

  if (!activePauseSources.has(source) || paused.has(source))
    return { source, day, runId, status: "paused_source" } satisfies SourceRunOutcome;

  const publishedRunId = yield* publishedRunForDay(source, day);
  // The attempt reuses this copy: a second read that failed would crawl the day again.
  let publishedCheckpoint: ProgressCheckpoint | null = null;

  if (publishedRunId !== null) {
    if (progressStore) publishedCheckpoint = yield* progressStore.load(day, source);

    // A publish whose reply was lost still has its checkpoint. That run goes on
    // to read its receipt and finish what follows a publish.
    if (publishedCheckpoint?.pendingPublish?.runId !== publishedRunId) {
      yield* syncDayPublished({ source, day, completedAt: startedAt });

      if (progressStore) yield* progressStore.clear(day, source);

      return { source, day, runId, status: "already_published" } satisfies SourceRunOutcome;
    }
  }

  const prior = yield* previousSourceCensus(source).pipe(
    Effect.catchTag("SourceCensusConflict", () => Effect.succeed(null)),
  );

  if (!prior) return { source, day, runId, status: "missing_baseline" } satisfies SourceRunOutcome;

  if (prior.publishedAt >= startedAt)
    return { source, day, runId, status: "not_due" } satisfies SourceRunOutcome;

  const attempt = yield* recordAttemptStart({ source, day, runId, startedAt });

  if (!attempt) return { source, day, runId, status: "not_due" } satisfies SourceRunOutcome;

  const executeAttempt = Effect.gen(function* () {
    let collector = createRunDiagnosticCollector();

    const persistDiagnostics = Effect.fnUntraced(function* (record: RunDiagnostics) {
      let logFields: Omit<
        RunDiagnostics,
        "version" | "recordedAt" | "yardIssues" | "warnings" | "errors"
      > & {
        readonly yardIssues?: RunDiagnostics["yardIssues"];
        readonly warnings?: RunDiagnostics["warnings"];
        readonly errors?: RunDiagnostics["errors"];
      } = {
        source: record.source,
        day: record.day,
        runId: record.runId,
        outcome: record.outcome,
      };

      if (record.error !== undefined) logFields = { ...logFields, error: record.error };

      if (record.acceptedYards !== undefined)
        logFields = { ...logFields, acceptedYards: record.acceptedYards };

      if (record.preservedYards !== undefined)
        logFields = { ...logFields, preservedYards: record.preservedYards };

      if (record.yardIssues.length > 0) logFields = { ...logFields, yardIssues: record.yardIssues };

      if (record.warnings.length > 0) logFields = { ...logFields, warnings: record.warnings };

      if (record.errors.length > 0) logFields = { ...logFields, errors: record.errors };

      if (record.deferrals !== undefined && record.deferrals.length > 0)
        logFields = { ...logFields, deferrals: record.deferrals };

      if (
        record.outcome !== "published" ||
        record.yardIssues.length > 0 ||
        (record.preservedYards !== undefined && record.preservedYards.length > 0)
      ) {
        yield* Effect.logWarning("Recorded ingestion run diagnostics", logFields);
      } else {
        yield* Effect.logInfo("Recorded ingestion run diagnostics", logFields);
      }

      if (!params.onDiagnostics) return;

      yield* params.onDiagnostics(record).pipe(
        Effect.tapCause((cause) =>
          Effect.logWarning("Failed to persist ingestion run diagnostics", {
            source,
            day,
            runId,
            outcome: record.outcome,
            cause: Cause.pretty(cause).slice(0, 500),
          }),
        ),
        Effect.ignore,
      );
    });

    // Transient runtime failures mark last_completed_at so the 2h retry policy
    // retries cleanly (up to MAX_ATTEMPTS_PER_DAY). Explicit supplier cooldowns
    // leave last_completed_at NULL so the attempt stays held until reconciled.
    const stop = Effect.fnUntraced(function* (
      status: "held" | "rejected",
      error: string,
      options?: { readonly holdOpen?: boolean; readonly preserveCheckpoint?: boolean },
    ) {
      const now = yield* Clock.currentTimeMillis;

      if (!options?.preserveCheckpoint && !isCheckpointResumeError(error)) {
        yield* persistDiagnostics(
          collector.finalize({
            source,
            day,
            runId,
            recordedAt: now,
            outcome: status,
            error,
          }),
        );
      }

      if (progressStore && !options?.preserveCheckpoint) yield* progressStore.clear(day, source);

      const completedAt = options?.holdOpen ? null : now;
      const validationRejected = status === "rejected";

      const recorded = yield* recordAttemptStop({
        source,
        day,
        runId,
        completedAt,
        validationRejected,
        error,
      });

      if (params.onProviderStatus && !isCheckpointResumeError(error))
        yield* params.onProviderStatus("retrying");

      const isExhausted =
        !isCheckpointResumeError(error) &&
        (validationRejected ||
          (recorded !== null &&
            (recorded.failedAttempts >= MAX_ATTEMPTS_PER_DAY ||
              recorded.attempts >= MAX_CHECKPOINT_ATTEMPTS_PER_DAY)));

      if (params.onTerminalFailure && isExhausted) {
        yield* params.onTerminalFailure({
          source,
          day,
          status,
          failedAttempts: recorded?.failedAttempts ?? 0,
          error: error.slice(0, 500),
        });
      }

      return { source, day, runId, status, error } satisfies SourceRunOutcome;
    });

    const saveTerminalCursor = (
      publishedRunId: string,
      publishedAt: number,
      cursor: TerminalCursorRecord["terminalCursor"],
    ) =>
      params.onTerminalCursor && cursor !== undefined
        ? params.onTerminalCursor({
            version: 1,
            source,
            day,
            runId: publishedRunId,
            publishedAt,
            terminalCursor: cursor,
          })
        : Effect.void;

    // A database failure says nothing about the crawl, so its checkpoint stays.
    // The first passes retry the publish quickly; after them each failure waits
    // the ordinary retry delay and counts toward MAX_ATTEMPTS_PER_DAY.
    const holdPublish = Effect.fnUntraced(function* (
      failure: SqlError,
      checkpoint: ProgressCheckpoint,
    ) {
      const failures = (checkpoint.consecutiveCooldowns ?? 0) + 1;

      yield* Effect.logWarning("Holding a finished crawl after a database failure", {
        source,
        day,
        runId,
        failures,
        reason: failure.reason._tag,
        error: String(failure),
      });

      if (!progressStore) return yield* stop("held", String(failure));

      yield* progressStore.save({ ...checkpoint, consecutiveCooldowns: failures });

      return yield* stop(
        "held",
        failures > MAX_CONSECUTIVE_ZERO_PROGRESS_COOLDOWNS
          ? String(failure)
          : CHECKPOINT_RESUME_ERROR,
        { preserveCheckpoint: true },
      );
    });

    const yardsByCode = new Map<string, CensusYard>();
    const vehiclesByVin = new Map<string, CensusVehicle>();
    const observedByKey = new Map<string, { vin: string; locationCode: string }>();

    let raw = 0;
    let pagesProcessed = 0;
    let processed = 0;
    let rejected = 0;
    let reportedDuplicates = 0;
    let cursor: unknown = undefined;
    let checkpointState: unknown = undefined;
    let checkpointStatePath: string | undefined = undefined;
    let consecutiveCooldowns = 0;
    let batchContinuation: ChunkRequest["batchContinuation"] = undefined;
    let batchSlices = 0;
    let completed = false;
    let resumedPublish: CensusIdentity | null = null;
    let publishFailures = 0;
    let crawlStartedAt = startedAt;

    let resumed = publishedCheckpoint;
    publishedCheckpoint = null;

    if (progressStore && !resumed) resumed = yield* progressStore.load(day, source);

    if (progressStore && !resumed && resumeDays > 0)
      resumed = yield* adoptEarlierProgress(
        progressStore,
        day,
        source,
        resumeDays,
        startedAt,
        maxCrawlAgeMs,
      );

    if (
      resumed &&
      resumed.source === source &&
      resumed.day === day &&
      !(resumed.pendingPublish && publishedRunId === resumed.pendingPublish.runId)
    ) {
      const resumedOrigin = checkpointCrawlStartedAt(resumed);

      if (
        resumedOrigin !== undefined &&
        isCrawlAgeExceeded(resumedOrigin, startedAt, maxCrawlAgeMs)
      ) {
        yield* Effect.logWarning("Discarding expired ingestion checkpoint; restarting fresh", {
          source,
          day,
          runId,
          crawlStartedAt: resumedOrigin,
          ageMs: startedAt - resumedOrigin,
          maxCrawlAgeMs,
        });

        if (progressStore) yield* progressStore.clear(day, source);

        resumed = null;
      }
    }

    if (
      resumed &&
      resumed.source === source &&
      resumed.day === day &&
      resumed.pendingPublish &&
      resumed.pendingPublish.source === source &&
      resumed.pendingPublish.day === day &&
      // A finished crawl whose inline publish failed keeps its yards and goes on below.
      resumed.yards.length === 0
    ) {
      const pending = resumed;
      const pendingPublish = resumed.pendingPublish;
      const terminalCursor = resumed.cursor;
      const pendingOrigin = checkpointCrawlStartedAt(pending);
      collector = createRunDiagnosticCollector(resumed.diagnostics);
      resumed = null;

      if (publishedRunId !== pendingPublish.runId && pendingOrigin !== undefined) {
        const publishCheckMs = yield* Clock.currentTimeMillis;

        if (isCrawlAgeExceeded(pendingOrigin, publishCheckMs, maxCrawlAgeMs)) {
          yield* Effect.logWarning("Aborting deferred ingestion publish; crawl exceeded max age", {
            source,
            day,
            runId,
            crawlStartedAt: pendingOrigin,
            ageMs: publishCheckMs - pendingOrigin,
            maxCrawlAgeMs,
          });

          return yield* stop(
            "held",
            `Crawl exceeded ${Math.round((maxCrawlAgeMs ?? MAX_SINGLE_DAY_RESUME_CRAWL_AGE_MS) / 3_600_000)}-hour age limit before publish; cleared stale checkpoint to restart fresh.`,
          );
        }
      }

      const deferred = yield* Effect.gen(function* () {
        const receipt = yield* publishSourceCensus(pendingPublish);
        const completedAt = yield* Clock.currentTimeMillis;
        yield* recordAttemptPublished({ source, day, runId, completedAt });

        return { receipt, completedAt };
      }).pipe(Effect.result);

      if (Result.isFailure(deferred))
        return isSqlError(deferred.failure)
          ? yield* holdPublish(deferred.failure, pending)
          : yield* stop("rejected", String(deferred.failure));

      const { receipt, completedAt } = deferred.success;

      if (collector.hasNotableFindings()) {
        yield* persistDiagnostics(
          collector.finalize({
            source,
            day,
            runId,
            recordedAt: completedAt,
            outcome: "published",
          }),
        );
      }

      // Checkpoints from before the cursor was kept hold null.
      if (terminalCursor !== null)
        yield* saveTerminalCursor(pendingPublish.runId, completedAt, terminalCursor);

      if (progressStore) yield* progressStore.clear(day, source);

      if (params.onProviderStatus) yield* params.onProviderStatus("published");

      return {
        source,
        day,
        runId,
        status: "published",
        accepted: receipt.accepted,
        observed: receipt.observed,
        yards: receipt.yards,
      } satisfies SourceRunOutcome;
    }

    if (resumed && resumed.source === source && resumed.day === day) {
      for (const yard of resumed.yards) yardsByCode.set(yard.code, yard);

      for (const vehicle of resumed.vehicles) vehiclesByVin.set(vehicle.vin, vehicle);

      for (const obs of resumed.observed) observedByKey.set(`${obs.locationCode}\0${obs.vin}`, obs);

      raw = resumed.raw;
      pagesProcessed = resumed.pagesProcessed;
      processed = resumed.processed;
      rejected = resumed.rejected;
      reportedDuplicates = resumed.reportedDuplicates;
      cursor = resumed.cursor;
      checkpointState = resumed.checkpointState;
      checkpointStatePath = resumed.checkpointStatePath ?? extractR2StatePath(resumed.cursor);
      consecutiveCooldowns = resumed.consecutiveCooldowns ?? 0;
      crawlStartedAt = checkpointCrawlStartedAt(resumed) ?? startedAt;
      collector = createRunDiagnosticCollector(resumed.diagnostics);

      if (resumed.pendingPublish) {
        completed = true;
        // An unplaced VIN means the crawl was held before its census was sealed.
        resumedPublish = resumed.observed.some((o) => o.locationCode === UNPLACED_LOCATION)
          ? null
          : resumed.pendingPublish;
        publishFailures = consecutiveCooldowns;
        cursor = resumed.cursor ?? undefined;
      }
    }

    // Release checkpoint arrays before entering the chunk loop to keep Worker RSS low.
    resumed = null;

    let initialPreviousCursor: unknown =
      !completed && cursor === undefined && params.loadPreviousCursor !== undefined
        ? yield* params.loadPreviousCursor()
        : undefined;

    const sourceContextData: unknown =
      !completed && params.loadSourceContext !== undefined
        ? yield* params.loadSourceContext()
        : undefined;

    const takeCheckpoint = (): ProgressCheckpoint => {
      const yards = [...yardsByCode.values()];
      yardsByCode.clear();
      const vehicles = [...vehiclesByVin.values()];
      vehiclesByVin.clear();
      const observed = [...observedByKey.values()];
      observedByKey.clear();

      const baseCheckpoint = {
        version: 1 as const,
        source,
        day,
        crawlStartedAt,
        cursor,
        pagesProcessed,
        raw,
        processed,
        rejected,
        reportedDuplicates,
        yards,
        vehicles,
        observed,
      };

      const withState =
        checkpointStatePath !== undefined
          ? { ...baseCheckpoint, checkpointStatePath }
          : checkpointState !== undefined
            ? { ...baseCheckpoint, checkpointState }
            : baseCheckpoint;

      const withCooldowns =
        consecutiveCooldowns > 0 ? { ...withState, consecutiveCooldowns } : withState;

      const checkpointDiagnostics = collector.toCheckpoint();

      return checkpointDiagnostics !== undefined
        ? { ...withCooldowns, diagnostics: checkpointDiagnostics }
        : withCooldowns;
    };

    let completedChunks = 0;

    while (!completed && completedChunks < maxChunks) {
      if (batchContinuation === undefined && completedChunks > 0) {
        const now = yield* Clock.currentTimeMillis;

        if (new Date(now).toISOString().slice(0, 10) !== day) {
          if (resumeDays > 0 && progressStore && cursor !== undefined) {
            yield* progressStore.save(takeCheckpoint());

            return yield* stop("held", CHECKPOINT_RESUME_ERROR, { preserveCheckpoint: true });
          }

          return yield* stop("held", "The UTC day changed before the next chunk.");
        }

        if (deadlineMs !== undefined && now >= deadlineMs) {
          if (progressStore && cursor !== undefined) {
            yield* progressStore.save(takeCheckpoint());

            return yield* stop("held", CHECKPOINT_RESUME_ERROR, {
              preserveCheckpoint: true,
            });
          }

          return yield* stop("held", "Pass soft deadline reached before terminal chunk.");
        }

        if ((yield* readPausedSources(now)).has(source))
          return yield* stop("held", "The source was paused during ingestion.");
      }

      let chunkRequest: ChunkRequest = { source, day, runId };

      if (cursor !== undefined) chunkRequest = { ...chunkRequest, cursor };

      if (cursor === undefined && initialPreviousCursor !== undefined)
        chunkRequest = { ...chunkRequest, previousCursor: initialPreviousCursor };

      const neededStatePath =
        cursor !== undefined
          ? (checkpointStatePath ?? extractR2StatePath(cursor))
          : extractR2StatePath(initialPreviousCursor);

      if (neededStatePath !== undefined && checkpointStateStore !== undefined) {
        const packed = yield* checkpointStateStore.load(neededStatePath);

        if (packed !== null) {
          chunkRequest = {
            ...chunkRequest,
            checkpointStatePath: neededStatePath,
            checkpointState: packed,
          };
        }
      } else if (checkpointState !== undefined) {
        chunkRequest = { ...chunkRequest, checkpointState };
      }

      const chunkNowMs = yield* Clock.currentTimeMillis;
      const usageMonth = kernelUsageMonth(chunkNowMs);

      const kernelUsage =
        kernelUsageStore !== undefined && METERED_KERNEL_SOURCES.has(source)
          ? yield* kernelUsageStore.load(source, usageMonth)
          : undefined;

      if (sourceContextData !== undefined || kernelUsage !== undefined) {
        const sourceContext =
          sourceContextData !== undefined && kernelUsage !== undefined
            ? { data: sourceContextData, kernelUsage }
            : sourceContextData !== undefined
              ? { data: sourceContextData }
              : { kernelUsage };

        chunkRequest = { ...chunkRequest, sourceContext };
      }

      if (batchContinuation !== undefined) chunkRequest = { ...chunkRequest, batchContinuation };

      const chunkResult = yield* runner.runChunk(chunkRequest).pipe(Effect.result);

      if (Result.isFailure(chunkResult)) {
        if (
          chunkResult.failure.transient &&
          chunkResult.failure.status === 503 &&
          progressStore &&
          cursor !== undefined
        ) {
          yield* Effect.logWarning("Preserving ingestion checkpoint after runner HTTP 503", {
            source,
            day,
            runId,
            error: chunkResult.failure.message,
          });
          yield* progressStore.save(takeCheckpoint());

          return yield* stop("held", CHECKPOINT_RESUME_ERROR, {
            preserveCheckpoint: true,
          });
        }

        const isNoContainerInstance =
          chunkResult.failure.transient &&
          chunkResult.failure.status === 503 &&
          chunkResult.failure.message.includes("NoContainerInstanceError");

        const isRolloutUnknownSource =
          chunkResult.failure.status === 400 &&
          chunkResult.failure.message.includes("Unknown ingestion source.");

        if (
          (isNoContainerInstance || isRolloutUnknownSource) &&
          cursor === undefined &&
          completedChunks === 0 &&
          batchContinuation === undefined
        ) {
          const priorDeferrals = parseContainerUnavailableDeferrals(attempt.previousError);

          if (
            priorDeferrals < MAX_CONTAINER_UNAVAILABLE_DEFERRALS &&
            attempt.attempts < MAX_CHECKPOINT_ATTEMPTS_PER_DAY
          ) {
            const nextDeferral = priorDeferrals + 1;

            yield* Effect.logWarning(
              isRolloutUnknownSource
                ? "Deferring chunk-1 ingestion after stale pre-rollout container HTTP 400"
                : "Deferring chunk-1 ingestion after container unavailability HTTP 503",
              {
                source,
                day,
                runId,
                deferral: nextDeferral,
                maxDeferrals: MAX_CONTAINER_UNAVAILABLE_DEFERRALS,
                error: chunkResult.failure.message,
              },
            );

            return yield* stop(
              "held",
              formatContainerUnavailableCooldownError(
                nextDeferral,
                CONTAINER_UNAVAILABLE_COOLDOWN_MS,
              ),
            );
          }

          yield* Effect.logWarning(
            "Container rollout deferral cap reached on chunk 1; recording failure",
            {
              source,
              day,
              runId,
              deferrals: priorDeferrals,
              maxDeferrals: MAX_CONTAINER_UNAVAILABLE_DEFERRALS,
              attempts: attempt.attempts,
              error: chunkResult.failure.message,
            },
          );
        }

        if (
          chunkResult.failure.transient &&
          MID_CRAWL_HTTP_403_RE.test(chunkResult.failure.message) &&
          progressStore &&
          cursor !== undefined
        ) {
          yield* Effect.logWarning(
            "Preserving validated ingestion checkpoint after mid-crawl HTTP 403",
            {
              source,
              day,
              runId,
              error: chunkResult.failure.message,
            },
          );
          yield* progressStore.save(takeCheckpoint());

          return yield* stop("held", chunkResult.failure.message, {
            preserveCheckpoint: true,
          });
        }

        return yield* stop(
          chunkResult.failure.transient ? "held" : "rejected",
          chunkResult.failure.message,
        );
      }

      const chunk = chunkResult.success;

      if (
        kernelUsageStore !== undefined &&
        chunk.kernelUsageEvents !== undefined &&
        chunk.kernelUsageEvents.length > 0
      ) {
        yield* kernelUsageStore.merge(source, usageMonth, chunk.kernelUsageEvents);
      }

      if (chunk.source !== source)
        return yield* stop("rejected", "The chunk belongs to a different ingestion source.");

      if (chunk.batchContinuation !== undefined && chunk.status === "complete")
        return yield* stop(
          "rejected",
          `Source ${source} returned complete status with pending batch continuation.`,
        );

      let nextCheckpointStatePath = checkpointStatePath;
      let nextCheckpointState = checkpointState;

      if (chunk.restart) {
        nextCheckpointStatePath = undefined;
        nextCheckpointState = undefined;
      }

      if (
        chunk.checkpointStatePath !== undefined &&
        isString(chunk.checkpointState) &&
        checkpointStateStore !== undefined
      ) {
        const stored = yield* checkpointStateStore
          .save(chunk.checkpointStatePath, chunk.checkpointState)
          .pipe(Effect.result);

        if (Result.isFailure(stored)) {
          if (progressStore && cursor !== undefined) {
            yield* progressStore.save(takeCheckpoint());

            return yield* stop(
              "held",
              `Failed to persist checkpoint state to R2 (${chunk.checkpointStatePath}): ${String(stored.failure)}`,
              { preserveCheckpoint: true },
            );
          }

          return yield* stop(
            "held",
            `Failed to persist checkpoint state to R2 (${chunk.checkpointStatePath}): ${String(stored.failure)}`,
          );
        }

        nextCheckpointStatePath = chunk.checkpointStatePath;
        nextCheckpointState = undefined;
      } else if (chunk.checkpointStatePath !== undefined) {
        nextCheckpointStatePath = chunk.checkpointStatePath;
        nextCheckpointState = undefined;
      } else if (chunk.checkpointState !== undefined) {
        nextCheckpointState = chunk.checkpointState;
      }

      if (chunk.retryAfterMs !== undefined && chunk.retryAfterMs > 0) {
        if (progressStore && chunk.status === "paused" && chunk.cursor !== undefined) {
          if (completedChunks === 0 && chunk.pagesProcessed === 0) {
            consecutiveCooldowns += 1;

            if (consecutiveCooldowns > MAX_CONSECUTIVE_ZERO_PROGRESS_COOLDOWNS) {
              collector.recordChunk(chunk);

              return yield* stop(
                "held",
                chunk.errors.join("; ") ||
                  `Source ${source} stayed in cooldown for ${consecutiveCooldowns} consecutive passes without advancing; clearing stale checkpoint.`,
              );
            }
          } else {
            consecutiveCooldowns = 0;
          }

          if (chunk.restart) {
            yardsByCode.clear();
            vehiclesByVin.clear();
            observedByKey.clear();
            pagesProcessed = 0;
            raw = 0;
            processed = 0;
            rejected = 0;
            reportedDuplicates = 0;
            crawlStartedAt = yield* Clock.currentTimeMillis;
            collector.reset();
          }

          collector.recordChunk(chunk);

          for (const yard of chunk.yards) yardsByCode.set(yard.code, yard);

          for (const vehicle of chunk.vehicles) {
            if (!vehiclesByVin.has(vehicle.vin)) vehiclesByVin.set(vehicle.vin, vehicle);
          }

          for (const obs of chunk.observedVins) {
            if (source !== "partsgalore") {
              const existing = vehiclesByVin.get(obs.vin);

              if (existing && existing.locationCode === obs.locationCode) continue;
            }

            observedByKey.set(`${obs.locationCode}\0${obs.vin}`, obs);
          }

          pagesProcessed += chunk.pagesProcessed;
          raw += chunk.raw;
          processed += chunk.processed;
          rejected += chunk.rejected;
          reportedDuplicates += chunk.duplicateVehicles;
          cursor = chunk.cursor;
          checkpointState = nextCheckpointState;
          checkpointStatePath = nextCheckpointStatePath;

          yield* progressStore.save(takeCheckpoint());

          const cooldownError = formatCheckpointCooldownError(
            chunk.retryAfterMs,
            chunk.deferral?.kind,
          );

          if (collector.hasNotableFindings()) {
            const recordedAt = yield* Clock.currentTimeMillis;

            yield* persistDiagnostics(
              collector.finalize({
                source,
                day,
                runId,
                recordedAt,
                outcome: "held",
                error: cooldownError,
              }),
            );
          }

          return yield* stop("held", cooldownError, {
            preserveCheckpoint: true,
          });
        }

        collector.recordChunk(chunk);

        return yield* stop(
          "held",
          `Supplier requested a cooldown of ${chunk.retryAfterMs} ms. Reconcile the original attempt before resuming.`,
          { holdOpen: true },
        );
      }

      if (chunk.status === "failed") {
        collector.recordChunk(chunk);

        return yield* stop(
          chunk.failureKind === "deterministic" ? "rejected" : "held",
          chunk.errors.join("; ") || `Source ${source} chunk failed.`,
        );
      }

      if (chunk.restart) {
        yardsByCode.clear();
        vehiclesByVin.clear();
        observedByKey.clear();
        pagesProcessed = 0;
        raw = 0;
        processed = 0;
        rejected = 0;
        reportedDuplicates = 0;
        crawlStartedAt = yield* Clock.currentTimeMillis;
        collector.reset();
      }

      collector.recordChunk(chunk);

      for (const yard of chunk.yards) yardsByCode.set(yard.code, yard);

      for (const vehicle of chunk.vehicles) {
        if (!vehiclesByVin.has(vehicle.vin)) vehiclesByVin.set(vehicle.vin, vehicle);
      }

      for (const obs of chunk.observedVins) {
        if (source !== "partsgalore") {
          const existing = vehiclesByVin.get(obs.vin);

          if (existing && existing.locationCode === obs.locationCode) continue;
        }

        observedByKey.set(`${obs.locationCode}\0${obs.vin}`, obs);
      }

      pagesProcessed += chunk.pagesProcessed;
      raw += chunk.raw;
      processed += chunk.processed;
      rejected += chunk.rejected;
      reportedDuplicates += chunk.duplicateVehicles;
      cursor = chunk.cursor;
      checkpointState = nextCheckpointState;
      checkpointStatePath = nextCheckpointStatePath;

      if (cursor !== undefined) initialPreviousCursor = undefined;

      if (chunk.pagesProcessed > 0) consecutiveCooldowns = 0;

      if (chunk.batchContinuation !== undefined) {
        batchContinuation = chunk.batchContinuation;
        batchSlices += 1;

        if (batchSlices > MAX_BATCH_CONTINUATION_SLICES)
          return yield* stop(
            "rejected",
            `Source ${source} exceeded ${MAX_BATCH_CONTINUATION_SLICES} batch continuation slices.`,
          );

        continue;
      }

      batchContinuation = undefined;
      batchSlices = 0;
      completedChunks += 1;

      if (chunk.status === "complete") {
        if (!chunk.terminal)
          return yield* stop(
            "rejected",
            `Source ${source} returned complete status without terminal proof.`,
          );

        completed = true;
        break;
      }
    }

    if (!completed)
      return yield* stop(
        "held",
        `Source ${source} exceeded ${maxChunks} chunks without reaching terminal completion.`,
      );

    if (!(resumedPublish !== null && publishedRunId === resumedPublish.runId)) {
      const publishCheckMs = yield* Clock.currentTimeMillis;

      if (isCrawlAgeExceeded(crawlStartedAt, publishCheckMs, maxCrawlAgeMs)) {
        yield* Effect.logWarning("Aborting ingestion publish; crawl exceeded max age", {
          source,
          day,
          runId,
          crawlStartedAt,
          ageMs: publishCheckMs - crawlStartedAt,
          maxCrawlAgeMs,
        });

        return yield* stop(
          "held",
          `Crawl exceeded ${Math.round((maxCrawlAgeMs ?? MAX_SINGLE_DAY_RESUME_CRAWL_AGE_MS) / 3_600_000)}-hour age limit before publish; cleared stale checkpoint to restart fresh.`,
        );
      }
    }

    const yards = [...yardsByCode.values()].sort((a, b) => a.code.localeCompare(b.code));
    yardsByCode.clear();
    // A checkpoint keeps crawl order: its parts share keys with the last one saved
    // mid-crawl, so a save that stops halfway must leave parts that still agree.
    const crawledVehicles = [...vehiclesByVin.values()];
    const vehicles = crawledVehicles.toSorted((a, b) => a.vin.localeCompare(b.vin));
    vehiclesByVin.clear();
    const acceptedCodes = new Set(yards.map((y) => y.code));

    const [firstYard] = yards;

    if (!firstYard)
      return yield* stop("rejected", `Source ${source} completed with zero accepted yards.`);

    const observations = [...observedByKey.values()];
    observedByKey.clear();

    // Publishing matches presence by VIN across the source, so any accepted yard can carry an
    // unplaced VIN. A preserved yard may own it, which would refuse the whole census.
    const known = observations.some((o) => o.locationCode === UNPLACED_LOCATION)
      ? yield* listKnownSourceYards(source).pipe(Effect.result)
      : null;

    const placeable =
      known !== null &&
      Result.isSuccess(known) &&
      known.success.every((code) => acceptedCodes.has(code));

    const acceptedVins = new Set(placeable ? vehicles.map((v) => v.vin) : []);

    // Filter extra observations to accepted yards so stageSourceCensusPart accepts them cleanly.
    const extraObserved = observations.flatMap((o) => {
      if (acceptedCodes.has(o.locationCode)) return [o];

      return placeable && o.locationCode === UNPLACED_LOCATION && !acceptedVins.has(o.vin)
        ? [{ vin: o.vin, locationCode: firstYard.code }]
        : [];
    });

    const parts = buildCensusParts({
      yards,
      vehicles,
      extraObserved,
      raw: Math.max(raw, processed, vehicles.length),
      processed: Math.max(processed, vehicles.length + rejected),
      rejected,
      reportedDuplicates,
    });

    const partDigests = parts.map(censusPartDigest);
    const [firstDigest, ...restDigests] = partDigests;

    if (!firstDigest) throw new Error("Expected at least one part digest.");

    const identityFor = (censusRunId: string): CensusIdentity => ({
      source,
      day,
      runId: censusRunId,
      closureSha256: closureDigest({ source, day, runId: censusRunId, parts: partDigests }),
    });

    let identity = identityFor(resumedPublish?.runId ?? runId);

    if (resumedPublish && resumedPublish.closureSha256 !== identity.closureSha256)
      return yield* stop(
        "held",
        `The saved crawl of ${source} no longer matches the census sealed from it, so it was not published. The next attempt crawls the source again.`,
      );

    const holdFinishedCrawl = (failure: SqlError, observed: ProgressCheckpoint["observed"]) => {
      const finished: ProgressCheckpoint = {
        version: 1,
        source,
        day,
        crawlStartedAt,
        cursor: cursor ?? null,
        pendingPublish: identity,
        pagesProcessed,
        raw,
        processed,
        rejected,
        reportedDuplicates,
        yards,
        vehicles: crawledVehicles,
        observed,
        consecutiveCooldowns: publishFailures,
      };

      const diagnostics = collector.toCheckpoint();

      return holdPublish(
        failure,
        diagnostics !== undefined ? { ...finished, diagnostics } : finished,
      );
    };

    // Sealing now would drop the unplaced VINs and mark their cars missing, so the
    // next pass places them.
    if (known !== null && Result.isFailure(known) && isSqlError(known.failure))
      return yield* holdFinishedCrawl(known.failure, observations);

    const openCensus = Effect.gen(function* () {
      const knownYards = yield* listKnownSourceYards(source);

      const allCodes = [...new Set([...acceptedCodes, ...knownYards])].sort((a, b) =>
        a.localeCompare(b),
      );

      const yardDispositions = allCodes.map((code) => ({
        code,
        disposition: acceptedCodes.has(code) ? ("accepted" as const) : ("preserved" as const),
      }));

      const [firstYard, ...restYards] = yardDispositions;

      if (!firstYard) throw new Error("Expected at least one yard disposition.");

      const planYards: CensusPlan["yards"] = [firstYard, ...restYards];
      collector.recordPlanYards(planYards);
      const priorAccepted = yield* scopedSourcePrior(source, planYards);
      const totalProcessed = Math.max(processed, vehicles.length + rejected);
      const totalRaw = Math.max(raw, totalProcessed);

      const baseExpected: CensusPlan["expected"] = {
        raw: totalRaw,
        processed: totalProcessed,
        rejected,
        unique: vehicles.length,
      };

      const expected: CensusPlan["expected"] =
        reportedDuplicates > 0 ? { ...baseExpected, reportedDuplicates } : baseExpected;

      const basePlan: CensusPlan = {
        ...identity,
        startedAt,
        priorAccepted,
        parts: [firstDigest, ...restDigests],
        yards: planYards,
        expected,
      };

      const plan =
        source === "partsgalore"
          ? {
              ...basePlan,
              explicitlyObservedVins: [...new Set(extraObserved.map(({ vin }) => vin))].sort(),
            }
          : basePlan;

      yield* openSourceCensus(plan);
    });

    const publishEffect = Effect.gen(function* () {
      // A retried publish keeps the plan its first pass opened: a census run has one plan.
      let opened = resumedPublish ? yield* readSourceCensusPlan(identity) : null;

      // Another source can take a car from this one between passes. The opened plan
      // counted it and cannot change, so an unpublished one gives way to a new plan.
      if (
        opened &&
        publishedRunId !== identity.runId &&
        (yield* scopedSourcePrior(source, opened.yards)) !== opened.priorAccepted
      ) {
        identity = identityFor(runId);
        opened = null;
      }

      if (opened) collector.recordPlanYards(opened.yards);
      else yield* openCensus;

      for (const part of parts) yield* stageSourceCensusPart(identity, part);

      // Drop staged part copies before publishing and snapshotting to keep Worker heap low.
      parts.length = 0;

      const beforePublishMs = yield* Clock.currentTimeMillis;

      // Large censuses (>= 20k vehicles) always hand off publishSourceCensus to a
      // fresh Worker invocation via pendingPublish so staging and publishing never
      // compete for the same 128 MiB isolate heap or CPU slice.
      const shouldDeferPublish =
        progressStore !== undefined &&
        (vehicles.length >= 20_000 || (deadlineMs !== undefined && beforePublishMs >= deadlineMs));

      if (shouldDeferPublish) {
        const checkpointDiagnostics = collector.toCheckpoint();

        const deferredBase: ProgressCheckpoint = {
          version: 1 as const,
          source,
          day,
          crawlStartedAt,
          // The next crawl continues from here once this census is published.
          cursor: cursor ?? null,
          pendingPublish: identity,
          pagesProcessed: 0,
          raw: 0,
          processed: 0,
          rejected: 0,
          reportedDuplicates: 0,
          yards: [],
          vehicles: [],
          observed: [],
        };

        const deferredCheckpoint =
          checkpointDiagnostics !== undefined
            ? { ...deferredBase, diagnostics: checkpointDiagnostics }
            : deferredBase;

        yield* progressStore.save(deferredCheckpoint);

        return { deferred: true as const };
      }

      const receipt = yield* publishSourceCensus(identity);
      const completedAt = yield* Clock.currentTimeMillis;
      yield* recordAttemptPublished({ source, day, runId, completedAt });

      return { deferred: false as const, receipt, completedAt };
    });

    const published = yield* publishEffect.pipe(Effect.result);

    if (Result.isFailure(published)) {
      if (!isSqlError(published.failure)) return yield* stop("rejected", String(published.failure));

      return yield* holdFinishedCrawl(published.failure, extraObserved);
    }

    if (published.success.deferred)
      return yield* stop("held", CHECKPOINT_RESUME_ERROR, { preserveCheckpoint: true });

    const { receipt, completedAt } = published.success;

    if (collector.hasNotableFindings()) {
      yield* persistDiagnostics(
        collector.finalize({
          source,
          day,
          runId,
          recordedAt: completedAt,
          outcome: "published",
        }),
      );
    }

    yield* saveTerminalCursor(identity.runId, completedAt, cursor);

    if (progressStore) yield* progressStore.clear(day, source);

    if (params.onPublished) {
      const observedVins = [
        ...new Set([...vehicles.map((v) => v.vin), ...extraObserved.map((o) => o.vin)]),
      ].sort();

      yield* params.onPublished({
        version: 1,
        source,
        day,
        runId: identity.runId,
        publishedAt: completedAt,
        terminalCursor: cursor,
        pagesProcessed,
        vehiclesProcessed: Math.max(processed, vehicles.length + rejected),
        uniqueVehicles: vehicles.length,
        duplicateVehicles: reportedDuplicates,
        rejectedVehicles: rejected,
        errors: [],
        vehicles,
        yards,
        observedVins,
      });
    }

    if (params.onProviderStatus) yield* params.onProviderStatus("published");

    return {
      source,
      day,
      runId,
      status: "published",
      accepted: receipt.accepted,
      observed: receipt.observed,
      yards: receipt.yards,
    } satisfies SourceRunOutcome;
  });

  // Guarantee an unexpected defect or unhandled failure after recordAttemptStart
  // never leaves last_completed_at NULL and orphans the source for the rest of the day.
  // recordAttemptStop filters on `last_completed_at IS NULL`, so a failure after
  // recordAttemptPublished cannot overwrite a completed publish.
  return yield* executeAttempt.pipe(
    Effect.onExit((exit) => {
      if (Exit.isSuccess(exit)) return Effect.void;

      return Effect.gen(function* () {
        const completedAt = yield* Clock.currentTimeMillis;

        yield* recordAttemptStop({
          source,
          day,
          runId,
          completedAt,
          validationRejected: false,
          error: Cause.pretty(exit.cause).slice(0, 500),
        });
      }).pipe(Effect.ignore);
    }),
  );
});
