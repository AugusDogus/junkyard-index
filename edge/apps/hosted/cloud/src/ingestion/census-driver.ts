import { createHash } from "node:crypto";
import type { IngestionSource } from "@junkyard-index/inventory/source";
import { Cause, Clock, Duration, Effect, Exit, Option, Result, Schema } from "effect";
import { isSqlError, type SqlError } from "effect/sql/SqlError";
import { isLockTimeoutError } from "../publication/lock-timeout.ts";
import { eligibleKeptVinsByYard, liveSourceYardCounts } from "../publication/baseline.ts";
import { KEPT_VEHICLE_LIMIT_PERCENT } from "../publication/source-policy.ts";
import {
  isYardDropTriggered,
  YARD_DROP_GUARD_CONFIRM_WINDOW_DAYS,
  YARD_DROP_GUARD_LARGE_CONFIRM_DAYS,
  YARD_DROP_GUARD_MIN_PRIOR,
  YARD_DROP_GUARD_SMALL_CONFIRM_DAYS,
  yardDropGuardThreshold,
} from "../publication/yard-drop-guard.ts";
import {
  censusPartDigest,
  openSourceCensus,
  publishSourceCensus,
  type SaveSourceCensus,
  refreshOpenSourceCensusPriorAccepted,
  previousSourceCensus,
  previousSourceYardCounts,
  readSourceCensusPlan,
  scopedSourcePreviousPublishedAt,
  scopedSourcePrior,
  stageSourceCensusPart,
} from "../publication/source.ts";
import type {
  CensusIdentity,
  CensusKeptVehicle,
  CensusKeptYard,
  CensusPart,
  CensusPlan,
  CensusVehicle,
  CensusYard,
} from "../publication/contracts.ts";
import { extractEngineHostCursorPartsPrefix, isUnifiedEngineHostCursor } from "./engine-runner.ts";
import {
  type AutorecyclerOrgGeoRecord,
  type ChunkContactCheck,
  type ChunkRequest,
  type ChunkResponse,
  IngestionDay,
  type KernelUsageEvent,
  type SourceRunOutcome,
  UNPLACED_LOCATION,
  type WeberbrothersDetailCacheEntry,
  type WeberbrothersDetailCacheMap,
} from "./contracts.ts";
import {
  isR2CheckpointStatePath,
  kernelUsageMonth,
  progressStreamedPartKey,
  type CheckpointStateReadResult,
  type ClearProgressCheckpointOptions,
  type HandoffSnapshot,
  type KernelUsageLedgerReadResult,
  type ProgressCheckpoint,
  type ProgressCheckpointReadResult,
  type ProgressCheckpointV1,
  type ProgressCheckpointV2,
  type StreamedPartReadResult,
  type StreamedVehiclePartRef,
  type TerminalCursorReadResult,
  type TerminalCursorRecord,
  type VinYardGroup,
  type WeberbrothersDetailCacheReadResult,
  type YardDropFlagEntry,
  type YardDropGuardState,
} from "./handoff-store.ts";
import { KernelPendingChunk } from "./kernel-pending-chunk.ts";
import { METERED_KERNEL_SOURCES, packContextData } from "./source-context.ts";
import { createRunDiagnosticCollector, type RunDiagnostics } from "./run-diagnostics.ts";
import { activePauseSources, readPausedSources } from "../source-pause.ts";
import type { ChunkRunner } from "./container-client.ts";
import {
  listKnownSourceYards,
  listStagedPartOrdinals,
  publishedRunForDay,
  recordAttemptStop,
  recordAttemptPublished,
  recordAttemptStart,
  syncDayPublished,
  type AutonomousPublishClaim,
} from "./day-store.ts";
import {
  CHECKPOINT_RESUME_DELAY_MS,
  CHECKPOINT_RESUME_ERROR,
  classifyIngestionFailure,
  CONTAINER_UNAVAILABLE_COOLDOWN_MS,
  countsAsExternalFailure,
  EXPIRED_LIFETIME_RESTART_ERROR,
  EXTERNAL_FAILURE_ALERT_THRESHOLD,
  formatCheckpointCooldownError,
  formatContainerUnavailableCooldownError,
  formatHardDeadlineResumeError,
  formatInternalRetryCapExceededError,
  formatInternalRetryError,
  formatStorageUnavailableCooldownError,
  isCheckpointResumeError,
  isExternalRefusalError,
  isInternalIngestionError,
  MAX_CHECKPOINT_ATTEMPTS_PER_DAY,
  MAX_CONSECUTIVE_HARD_DEADLINE_RESUMES,
  MAX_CONSECUTIVE_INTERNAL_RETRIES,
  MAX_CONTAINER_UNAVAILABLE_DEFERRALS,
  MAX_STORAGE_UNAVAILABLE_DEFERRALS,
  parseConsecutiveInternalRetries,
  parseContainerUnavailableDeferrals,
  parseStorageUnavailableDeferrals,
  STORAGE_UNAVAILABLE_COOLDOWN_MS,
} from "./schedule.ts";
import type { ProviderReportState } from "./better-stack-providers.ts";

export interface ProgressCheckpointStore {
  readonly load: (
    day: typeof IngestionDay.Type,
    source: IngestionSource,
  ) => Effect.Effect<ProgressCheckpointReadResult>;
  readonly save: (checkpoint: ProgressCheckpoint) => Effect.Effect<boolean>;
  readonly clear: (
    day: typeof IngestionDay.Type,
    source: IngestionSource,
    options?: ClearProgressCheckpointOptions,
  ) => Effect.Effect<void>;
  readonly writePart?: (
    key: string,
    vehicles: readonly CensusVehicle[],
  ) => Effect.Effect<void, unknown>;
  readonly readPart?: (key: string) => Effect.Effect<StreamedPartReadResult>;
  readonly deleteParts?: (keys: readonly string[]) => Effect.Effect<void>;
}

export interface CheckpointStateStore {
  readonly load: (path: string) => Effect.Effect<CheckpointStateReadResult>;
  readonly save: (path: string, packed: string) => Effect.Effect<void, unknown>;
  readonly delete?: (paths: readonly string[]) => Effect.Effect<void>;
}

export interface KernelUsageLedgerStore {
  readonly load: (
    source: IngestionSource,
    month: string,
  ) => Effect.Effect<KernelUsageLedgerReadResult, unknown>;
  readonly merge: (
    source: IngestionSource,
    month: string,
    events: readonly KernelUsageEvent[],
  ) => Effect.Effect<void>;
  /** Saves `row` before the spending it stands for. Unlike `merge`, a write
   * that fails is reported, and nothing may be spent then. */
  readonly reserve: (
    source: IngestionSource,
    month: string,
    row: KernelUsageEvent,
  ) => Effect.Effect<void, unknown>;
}

export interface AutorecyclerOrgGeoLedgerStore {
  readonly load: () => Effect.Effect<readonly AutorecyclerOrgGeoRecord[]>;
  readonly merge: (updates: readonly AutorecyclerOrgGeoRecord[]) => Effect.Effect<void>;
}

export interface WeberbrothersDetailCacheStore {
  readonly load: (nowMs: number) => Effect.Effect<WeberbrothersDetailCacheReadResult, unknown>;
  readonly merge: (updates: WeberbrothersDetailCacheMap, nowMs: number) => Effect.Effect<void>;
}

export interface YardDropGuardStore {
  readonly load: (source: IngestionSource) => Effect.Effect<YardDropGuardState>;
  readonly save: (
    source: IngestionSource,
    yards: YardDropGuardState,
    nowMs: number,
  ) => Effect.Effect<void>;
}

export interface YardDropPreservedAlert {
  readonly source: IngestionSource;
  readonly yard: string;
  readonly day: typeof IngestionDay.Type;
  readonly priorAccepted: number;
  readonly observedCount: number;
  readonly dropPercent: number;
  readonly heldDays: number;
  readonly confirmationDaysRequired: number;
  readonly remainingDaysToConfirm: number;
  readonly reason: string;
}

export interface YardContactNotice {
  readonly source: IngestionSource;
  readonly day: typeof IngestionDay.Type;
  readonly checks: readonly ChunkContactCheck[];
}

export * from "../publication/yard-drop-guard.ts";

function utcDayDiff(laterDay: string, earlierDay: string): number {
  return Math.round((Date.parse(laterDay) - Date.parse(earlierDay)) / 86_400_000);
}

const PreservedCodeObject = Schema.Struct({ code: Schema.NonEmptyString });

const PreservedFieldEnvelope = Schema.Struct({
  preserved: Schema.optionalKey(Schema.Array(Schema.Unknown)),
});

const decodePreservedEnvelope = Schema.decodeUnknownOption(PreservedFieldEnvelope);
const decodePreservedCodeString = Schema.decodeUnknownOption(Schema.NonEmptyString);
const decodePreservedCodeObject = Schema.decodeUnknownOption(PreservedCodeObject);

function extractPreservedCodes(
  envelope: Option.Option<typeof PreservedFieldEnvelope.Type>,
): readonly string[] {
  if (Option.isNone(envelope) || envelope.value.preserved === undefined) return [];

  const codes: string[] = [];

  for (const entry of envelope.value.preserved) {
    const plain = decodePreservedCodeString(entry);

    if (Option.isSome(plain)) {
      const trimmed = plain.value.trim();

      if (trimmed.length > 0) codes.push(trimmed);

      continue;
    }

    const obj = decodePreservedCodeObject(entry);

    if (Option.isSome(obj)) {
      const trimmed = obj.value.code.trim();

      if (trimmed.length > 0) codes.push(trimmed);
    }
  }

  return codes;
}

function pruneExpiredDropFlags(flags: YardDropGuardState, today: string) {
  const kept = new Map<string, YardDropFlagEntry>();

  for (const [code, entry] of Object.entries(flags)) {
    const validDays = [...new Set(entry.flaggedDays)]
      .filter((flaggedDay) => {
        const diff = utcDayDiff(today, flaggedDay);

        return diff >= 0 && diff <= YARD_DROP_GUARD_CONFIRM_WINDOW_DAYS;
      })
      .sort((a, b) => a.localeCompare(b));

    const [firstDay, ...restDays] = validDays;

    if (firstDay !== undefined) {
      kept.set(code, {
        ...entry,
        flaggedDays: [firstDay, ...restDays],
      });
    }
  }

  return kept;
}

const REQUIRED_POSTGRES_CONTEXT_SOURCES: ReadonlySet<IngestionSource> = new Set<IngestionSource>([
  "pullapart",
  "hollanderstores",
]);

const MAX_VEHICLES_PER_PART = 1000;
const MAX_CHUNKS_PER_RUN = 250;
const MAX_BATCH_CONTINUATION_SLICES = 100;
const MID_CRAWL_HTTP_403_RE = /\b(?:HTTP\s*403|received\s+(?:HTTP\s*)?403)\b/iu;

const EXPIRED_CENSUS_LIFETIME_RE =
  /(?:census(?:\s+lifetime)?\s+expired|run\s+deadline\s+expired|one-day\s+deadline\s+expired|one-hour\s+census\s+deadline|hour\/body\s+bound\s+is\s+exhausted|48-hour\s+deadline\s+exceeded|census\s+exceeded\s+(?:one\s+hour|its\s+one-hour\s+bound)|24-hour\s+crawl\s+limit\s+exceeded|18-hour\s+limit(?:\s+exceeded|\s+for\s+evidence)|run\s+start\s+timestamp\s+is\s+more\s+than\s+5\s+minutes\s+in\s+the\s+future|less\s+than\s+one\s+chunk\s+left\s+before\s+its\s+(?:one-day|three-day\s+\w+\s+census)\s+deadline|set-date\s+searches\s+no\s+longer\s+answer\s+for\s+the\s+catalog:.*older\s+than)/iu;

const MAX_CONSECUTIVE_ZERO_PROGRESS_COOLDOWNS = 4;
const DEFAULT_PART_IO_RETRY_DELAYS_MS: readonly number[] = [100, 250, 500];
const HARD_DEADLINE_CLEANUP_TIMEOUT = Duration.seconds(15);
const HARD_DEADLINE_ABORT_ERROR = "Pass hard deadline reached; attempt aborted to prevent overlap.";
const DEFAULT_PUBLISH_LOCK_TIMEOUT_MS = 90_000;
const PUBLISH_HARD_DEADLINE_BUFFER_MS = 60_000;

class StreamedPartIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StreamedPartIntegrityError";
  }
}

class StreamedPartStorageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StreamedPartStorageError";
  }
}

function closureDigest(params: {
  readonly source: IngestionSource;
  readonly day: typeof IngestionDay.Type;
  readonly runId: string;
  readonly parts: readonly string[];
}): string {
  return createHash("sha256").update(JSON.stringify(params)).digest("hex");
}

function buildVehicleCensusPart(ordinal: number, vehicles: readonly CensusVehicle[]): CensusPart {
  return {
    ordinal,
    yards: [],
    vehicles: [...vehicles],
    observed: vehicles.map((vehicle) => ({
      vin: vehicle.vin,
      locationCode: vehicle.locationCode,
    })),
    raw: vehicles.length,
    processed: vehicles.length,
    rejected: 0,
  };
}

function buildMetadataCensusPart(params: {
  readonly ordinal: number;
  readonly yards: readonly CensusYard[];
  readonly extraObserved: readonly { readonly vin: string; readonly locationCode: string }[];
  readonly vehicleCount: number;
  readonly raw: number;
  readonly processed: number;
  readonly rejected: number;
  readonly reportedDuplicates: number;
}): CensusPart {
  const totalProcessed = Math.max(params.processed, params.vehicleCount + params.rejected);
  const totalRaw = Math.max(params.raw, totalProcessed);
  const partProcessed = totalProcessed - params.vehicleCount;
  const partRaw = totalRaw - params.vehicleCount;

  const observedMap = new Map<string, { vin: string; locationCode: string }>();

  for (const obs of params.extraObserved) {
    observedMap.set(`${obs.locationCode}\0${obs.vin}`, {
      vin: obs.vin,
      locationCode: obs.locationCode,
    });
  }

  const basePart: CensusPart = {
    ordinal: params.ordinal,
    yards: [...params.yards],
    vehicles: [],
    observed: [...observedMap.values()],
    raw: partRaw,
    processed: partProcessed,
    rejected: params.rejected,
  };

  return params.reportedDuplicates > 0
    ? { ...basePart, reportedDuplicates: params.reportedDuplicates }
    : basePart;
}

function buildVinYards(
  vinYardIndex: ReadonlyMap<string, string>,
  excludedVins?: ReadonlySet<string>,
): VinYardGroup[] {
  const byLocation = new Map<string, string[]>();

  for (const [vin, locationCode] of vinYardIndex) {
    if (excludedVins?.has(vin)) continue;

    let group = byLocation.get(locationCode);

    if (group === undefined) {
      group = [];
      byLocation.set(locationCode, group);
    }

    group.push(vin);
  }

  const groups: VinYardGroup[] = [];

  for (const [locationCode, vins] of byLocation) {
    groups.push({ locationCode, vins });
  }

  return groups;
}

export interface TerminalSourceFailure {
  readonly source: IngestionSource;
  readonly day: typeof IngestionDay.Type;
  readonly status: "held" | "rejected";
  readonly failedAttempts: number;
  readonly error: string;
}

export interface AttemptFailureEvent {
  readonly source: IngestionSource;
  readonly day: typeof IngestionDay.Type;
  readonly runId: string;
  readonly status: "held" | "rejected";
  readonly error: string;
  readonly failedAt: number;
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

const CursorWithStatePath = Schema.Struct({
  statePath: Schema.NonEmptyString,
});

const decodeCursorWithStatePath = Schema.decodeUnknownOption(CursorWithStatePath);
const isString = Schema.is(Schema.String);

/** Inspects only plain uncompressed object cursors for an R2 statePath.
 * Packed `"gzip:..."` cursors are never gunzipped in the Worker isolate; the
 * container sends `checkpointStatePath` explicitly in ChunkResponse and
 * `TerminalCursorRecord.checkpointStatePath` carries it across runs. */
function extractPlainR2StatePath(cursor: ProgressCheckpoint["cursor"]): string | undefined {
  const decoded = decodeCursorWithStatePath(cursor);

  if (Option.isNone(decoded)) return undefined;

  return isR2CheckpointStatePath(decoded.value.statePath) ? decoded.value.statePath : undefined;
}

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
  loadCheckpoint: (
    targetDay: typeof IngestionDay.Type,
    targetSource: IngestionSource,
  ) => Effect.Effect<ProgressCheckpointReadResult>,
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

    // Never carry over a checkpoint from a day that already published, and never
    // reach back past an already-published day to an even older checkpoint.
    const earlierPublishedRunId = yield* publishedRunForDay(source, earlierDay);

    if (earlierPublishedRunId !== null) break;

    const earlierRead = yield* loadCheckpoint(earlierDay, source);

    if (earlierRead.status === "read_error") return earlierRead;

    if (earlierRead.status === "corrupt") {
      yield* Effect.logWarning(
        "Ignoring corrupt carried-over ingestion checkpoint; continuing search",
        {
          source,
          day,
          earlierDay,
          reason: earlierRead.reason,
        },
      );
      continue;
    }

    if (earlierRead.status === "missing") continue;

    const earlier = earlierRead.checkpoint;

    if (earlier.source !== source || earlier.pendingPublish || earlier.crawlCompleted) continue;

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

    const { expiredRestartUsed: _priorDayRestart, ...carriedEarlier } = earlier;
    void _priorDayRestart;
    const saved = yield* store.save({ ...carriedEarlier, day });

    if (!saved) return { status: "missing" } as const;

    const movedRead = yield* loadCheckpoint(day, source);

    if (movedRead.status === "read_error") return movedRead;

    if (movedRead.status === "found") {
      // Preserve immutable R2 vehicle parts written under earlierDay because
      // the adopted manifest under `day` continues to reference their keys.
      yield* store.clear(earlierDay, source, { keepParts: true });

      return movedRead;
    }

    return { status: "missing" } as const;
  }

  return { status: "missing" } as const;
});

export const runSourceDailyIngestion = Effect.fnUntraced(function* (params: {
  readonly source: IngestionSource;
  readonly day: typeof IngestionDay.Type;
  readonly runId: string;
  readonly runner: ChunkRunner;
  readonly maxChunks?: number;
  readonly deadlineMs?: number;
  readonly hardDeadlineMs?: number;
  readonly republish?: boolean;
  readonly progressStore?: ProgressCheckpointStore;
  /** Earlier UTC days whose unfinished progress this source may continue. Only
   * for a source whose own census deadline is longer than a day. */
  readonly resumeDays?: number;
  /** Maximum wall-clock age from crawl start allowed to resume or publish.
   * Defaults to 24 hours when `resumeDays === 1`. */
  readonly maxCrawlAgeMs?: number;
  readonly loadPreviousCursor?: () => Effect.Effect<unknown>;
  /** Full prior terminal cursor record including explicit `checkpointStatePath`
   * and discriminated error states so the Worker never gunzips cursors and
   * holds on R2 read/corrupt errors instead of cold-crawling. */
  readonly loadPreviousCursorRecord?: () => Effect.Effect<TerminalCursorReadResult>;
  /** Live per-source crawl context hydrated from Postgres (`pullapart`,
   * `upullrparts`, `pullnsave`, `hollanderstores`). */
  readonly loadSourceContext?: () => Effect.Effect<unknown, unknown>;
  /** R2-backed checkpointState store (replacing Vercel Blob statePath objects). */
  readonly checkpointStateStore?: CheckpointStateStore;
  /** R2-backed monthly Kernel browser spend ledger for metered sources. */
  readonly kernelUsageStore?: KernelUsageLedgerStore;
  /** R2-backed AutoRecycler organization geo cache (seeded from Turso). */
  readonly autorecyclerOrgGeoStore?: AutorecyclerOrgGeoLedgerStore;
  /** R2-backed Weber Brothers detail cache (90-day TTL, replacing Upstash). */
  readonly weberbrothersDetailCacheStore?: WeberbrothersDetailCacheStore;
  /** R2-backed URG IIS captured census seeds (`urgiis-census-seeds/v1/`). */
  readonly loadUrgiisCensusSeeds?: () => Effect.Effect<Readonly<Record<string, string>>>;
  readonly onPublished?: (snapshot: HandoffSnapshot) => Effect.Effect<void>;
  /** Called after every accepted publish that has a cursor, deferred ones included.
   * Returns `false` or fails when persistence did not commit; superseded terminal
   * state is deleted only after this succeeds with a non-false result. */
  readonly onTerminalCursor?: (
    record: TerminalCursorRecord,
  ) => Effect.Effect<boolean | void, unknown>;
  readonly onDiagnostics?: (diagnostics: RunDiagnostics) => Effect.Effect<void, unknown>;
  readonly onProviderStatus?: (state: ProviderReportState) => Effect.Effect<void>;
  readonly onAttemptFailure?: (failure: AttemptFailureEvent) => Effect.Effect<void>;
  readonly onTerminalFailure?: (failure: TerminalSourceFailure) => Effect.Effect<void>;
  /** R2-backed per-yard drop guard state for 2nd-day confirmation across UTC days. */
  readonly yardDropGuardStore?: YardDropGuardStore;
  /** Emitted the first time a yard is preserved by the per-yard drop guard. */
  readonly onYardDropPreserved?: (alert: YardDropPreservedAlert) => Effect.Effect<void>;
  /** Called once a crawl is complete with each compared yard's contact details,
   * matching yards included. It never holds back a publish. */
  readonly onYardContacts?: (notice: YardContactNotice) => Effect.Effect<unknown, unknown>;
  /** Optional retry backoff schedule (ms) and sleep override for R2 part and checkpoint I/O. */
  readonly partIoBackoffMs?: readonly number[];
  readonly sleep?: (delayMs: number) => Effect.Effect<void>;
  /** Where a save runs. Without it, in this Worker. */
  readonly saveCensus?: SaveSourceCensus;
  /** Optional serializer (e.g. a 1-permit Semaphore) so concurrent lanes never
   * contend inside `publishSourceCensus` at the same time while crawling continues. */
  readonly withPublishLock?: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  /** Maximum PostgreSQL lock wait (ms) inside `publishSourceCensus` before
   * failing fast with `55P03` and saving a clean deferred publish checkpoint. */
  readonly publishLockTimeoutMs?: number;
  /** Minimum remaining time (ms) before `hardDeadlineMs` required to enter
   * `publishSourceCensus`; below this buffer, publish defers cleanly instead. */
  readonly publishHardDeadlineBufferMs?: number;
  /** Checked before starting each chunk so deploy drain saves progress cleanly
   * without cutting off staging or publishing once crawling completes. */
  readonly shouldDrain?: () => Effect.Effect<boolean>;
  /** Enables chunk-bundled raw-page recording for this pass when true. */
  readonly recordingEnabled?: boolean;
  /** Maximum UTC calendar days after `day` during which a finished crawl may still publish (0 = exact same UTC day). */
  readonly publishDayGraceDays?: number;
  /** Stable plan start timestamp anchored across same-run publish retries (clamped to `day`). */
  readonly planStartedAt?: number;
  /** Whether >= 20,000-vehicle publishes defer via progressStore (true for legacy Workers, false for autonomous). */
  readonly deferLargePublish?: boolean;
  /** Yard codes owned by a tenant-scoped autonomous run (scopes prior-publish checks to that tenant). */
  readonly scopedYardCodes?: readonly [string, ...string[]];
  /** Optional single URG IIS tenant code for a per-yard same-day retry. */
  readonly urgiisTenantCode?: string;
  /** Autonomous R2-to-Postgres publish claim mode (enables same-run retries and per-tenant URG isolation). */
  readonly autonomousClaim?: AutonomousPublishClaim;
}) {
  const { source, day, runId, runner, deadlineMs, hardDeadlineMs, progressStore } = params;
  const saveCensus = params.saveCensus ?? publishSourceCensus;
  const republish = params.republish ?? false;

  const requirePublishedDay =
    params.scopedYardCodes !== undefined && params.autonomousClaim === undefined;

  const deferLargePublish = params.deferLargePublish ?? true;
  const maxChunks = params.maxChunks ?? MAX_CHUNKS_PER_RUN;
  const resumeDays = params.resumeDays ?? 0;
  const partIoBackoffMs = params.partIoBackoffMs ?? DEFAULT_PART_IO_RETRY_DELAYS_MS;

  const configuredPublishLockTimeoutMs =
    params.publishLockTimeoutMs !== undefined
      ? Math.max(1, Math.floor(params.publishLockTimeoutMs))
      : DEFAULT_PUBLISH_LOCK_TIMEOUT_MS;

  const configuredPublishDeadlineBufferMs =
    params.publishHardDeadlineBufferMs !== undefined
      ? Math.max(0, Math.floor(params.publishHardDeadlineBufferMs))
      : PUBLISH_HARD_DEADLINE_BUFFER_MS;

  // Returns the bounded lock_timeout (ms) for publishSourceCensus, or null when
  // the remaining hard-deadline budget is already at or below the cleanup buffer.
  const resolvePublishLockTimeoutMs = (nowMs: number): number | null => {
    if (hardDeadlineMs === undefined) return configuredPublishLockTimeoutMs;

    const availableMs = hardDeadlineMs - nowMs - configuredPublishDeadlineBufferMs;

    if (availableMs <= 0) return null;

    return Math.min(configuredPublishLockTimeoutMs, availableMs);
  };

  const saveOptions = (lockTimeoutMs: number | null) => ({
    ...(lockTimeoutMs !== null ? { lockTimeoutMs } : undefined),
    ...(hardDeadlineMs !== undefined ? { deadlineMs: hardDeadlineMs } : undefined),
  });

  const sleep =
    params.sleep ?? ((delayMs: number) => (delayMs > 0 ? Effect.sleep(delayMs) : Effect.void));

  const runPublish = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    params.withPublishLock ? params.withPublishLock(effect) : effect;

  const loadCheckpointWithRetry = Effect.fnUntraced(function* (
    targetDay: typeof IngestionDay.Type,
    targetSource: IngestionSource,
  ) {
    if (!progressStore) return { status: "missing" } satisfies ProgressCheckpointReadResult;

    for (let attemptIndex = 0; ; attemptIndex += 1) {
      const result = yield* progressStore.load(targetDay, targetSource);

      if (result.status !== "read_error") return result;

      const delayMs = partIoBackoffMs[attemptIndex];

      if (delayMs === undefined) return result;

      yield* Effect.logWarning("Retrying R2 progress checkpoint read after transient error", {
        source: targetSource,
        day: targetDay,
        runId,
        attempt: attemptIndex + 1,
        maxRetries: partIoBackoffMs.length,
        delayMs,
        error: result.message,
      });
      yield* sleep(delayMs);
    }
  });

  const partStore =
    progressStore?.writePart !== undefined && progressStore.readPart !== undefined
      ? {
          writePart: progressStore.writePart,
          readPart: progressStore.readPart,
          deleteParts: progressStore.deleteParts,
        }
      : null;

  const maxCrawlAgeMs =
    params.maxCrawlAgeMs ?? (resumeDays === 1 ? MAX_SINGLE_DAY_RESUME_CRAWL_AGE_MS : undefined);

  const startedAt = yield* Clock.currentTimeMillis;

  const maxDayLagDays = Math.max(0, Math.floor(params.publishDayGraceDays ?? 0));
  const dayStartMs = Date.parse(`${day}T00:00:00.000Z`);
  const dayEndMs = Date.parse(`${day}T23:59:59.999Z`);

  const dayLagFor = (ms: number) => {
    const utcDay = new Date(ms).toISOString().slice(0, 10);

    return Math.round((Date.parse(utcDay) - Date.parse(day)) / 86_400_000);
  };

  const isWithinDayGrace = (ms: number) => {
    const lag = dayLagFor(ms);

    return lag >= 0 && lag <= maxDayLagDays;
  };

  const dayLagDays = dayLagFor(startedAt);

  if (dayLagDays < 0 || dayLagDays > maxDayLagDays)
    return { source, day, runId, status: "not_due" } satisfies SourceRunOutcome;

  if (requirePublishedDay && !republish)
    return { source, day, runId, status: "not_due" } satisfies SourceRunOutcome;

  // Publication requires `plan.startedAt` to fall on `day`. When an autonomous crawl
  // started before UTC midnight and publishes within the grace window, anchor the plan
  // start timestamp to the end of `day` (or the stable per-run timestamp) while keeping
  // `startedAt` as the live clock.
  const anchoredCandidate =
    params.planStartedAt !== undefined && Number.isFinite(params.planStartedAt)
      ? Math.min(Math.trunc(params.planStartedAt), dayEndMs, startedAt)
      : undefined;

  const planStartedAt =
    anchoredCandidate !== undefined && anchoredCandidate >= dayStartMs
      ? anchoredCandidate
      : dayLagDays > 0
        ? dayEndMs
        : startedAt;

  const paused = yield* readPausedSources(startedAt);

  if (!activePauseSources.has(source) || paused.has(source))
    return { source, day, runId, status: "paused_source" } satisfies SourceRunOutcome;

  const publishedRunId = yield* publishedRunForDay(source, day);
  // The attempt reuses this copy: a second read that failed would crawl the day again.
  let publishedCheckpoint: ProgressCheckpoint | null = null;

  if (publishedRunId !== null) {
    if (progressStore) {
      const loaded = yield* loadCheckpointWithRetry(day, source);

      if (loaded.status === "read_error") {
        const message = `Failed to read progress checkpoint for ${source} (${day}) from R2 while checking published run ${publishedRunId}: ${loaded.message}`;

        yield* Effect.logWarning(
          "Holding already-published check after persistent R2 checkpoint read error",
          {
            source,
            day,
            runId,
            publishedRunId,
            error: loaded.message,
          },
        );

        return { source, day, runId, status: "held", error: message } satisfies SourceRunOutcome;
      }

      if (loaded.status === "corrupt") {
        yield* Effect.logWarning(
          "Ignoring corrupt progress checkpoint for already-published source",
          {
            source,
            day,
            runId,
            publishedRunId,
            reason: loaded.reason,
          },
        );
      } else if (loaded.status === "found") {
        publishedCheckpoint = loaded.checkpoint;
      }
    }

    // A publish whose reply was lost still has its checkpoint. That run goes on
    // to read its receipt and finish what follows a publish.
    if (!republish && publishedCheckpoint?.pendingPublish?.runId !== publishedRunId) {
      yield* syncDayPublished({ source, day, completedAt: startedAt });

      if (progressStore) yield* progressStore.clear(day, source);

      return { source, day, runId, status: "already_published" } satisfies SourceRunOutcome;
    }
  }

  const prior = yield* previousSourceCensus(source).pipe(
    Effect.catchTag("SourceCensusConflict", () => Effect.succeed(null)),
  );

  if (!prior) return { source, day, runId, status: "missing_baseline" } satisfies SourceRunOutcome;

  const priorPublishedAt =
    params.autonomousClaim?.kind === "tenant" && params.scopedYardCodes !== undefined
      ? yield* scopedSourcePreviousPublishedAt(source, [
          { code: params.scopedYardCodes[0], disposition: "accepted" },
          ...params.scopedYardCodes
            .slice(1)
            .map((code) => ({ code, disposition: "accepted" as const })),
        ])
      : prior.publishedAt;

  if (priorPublishedAt >= planStartedAt)
    return { source, day, runId, status: "not_due" } satisfies SourceRunOutcome;

  const attempt = yield* recordAttemptStart({
    source,
    day,
    runId,
    startedAt,
    allowRepublish: republish,
    ...(requirePublishedDay ? { requirePublished: true } : undefined),
    ...(params.autonomousClaim !== undefined
      ? { autonomousClaim: params.autonomousClaim }
      : undefined),
  });

  if (!attempt) return { source, day, runId, status: "not_due" } satisfies SourceRunOutcome;

  // Lightweight checkpoint status tracked across executeAttempt so a hard-deadline
  // abort can resume cleanly from an intact R2 checkpoint (up to the consecutive cap)
  // without retaining full checkpoint arrays in Worker memory.
  let hasIntactCheckpoint = false;
  let consecutiveHardDeadlines = 0;

  const notifyAttemptFailure = (status: "held" | "rejected", error: string, failedAt: number) =>
    params.onAttemptFailure === undefined || isCheckpointResumeError(error)
      ? Effect.void
      : params
          .onAttemptFailure({ source, day, runId, status, error: error.slice(0, 1000), failedAt })
          .pipe(
            Effect.timeoutOption("5 seconds"),
            Effect.asVoid,
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.interrupt
                : Effect.logWarning("Attempt failure hook failed (fail-open)", {
                    source,
                    day,
                    runId,
                    cause: Cause.pretty(cause).slice(0, 500),
                  }),
            ),
          );

  const maybeEmitTerminalFailure = Effect.fnUntraced(function* (outcome: {
    readonly status: "held" | "rejected";
    readonly error: string;
    readonly completedAt: number | null;
    readonly validationRejected: boolean;
    readonly recorded: { readonly attempts: number; readonly failedAttempts: number } | null;
  }) {
    if (!params.onTerminalFailure || outcome.recorded === null) return;

    const externalFailure = outcome.completedAt !== null && countsAsExternalFailure(outcome.error);

    const hitExternalThreshold =
      !isCheckpointResumeError(outcome.error) &&
      externalFailure &&
      outcome.recorded.failedAttempts === EXTERNAL_FAILURE_ALERT_THRESHOLD;

    const hitDailyAttemptCeiling =
      outcome.recorded.attempts >= MAX_CHECKPOINT_ATTEMPTS_PER_DAY &&
      outcome.recorded.failedAttempts < EXTERNAL_FAILURE_ALERT_THRESHOLD;

    if (!outcome.validationRejected && !hitExternalThreshold && !hitDailyAttemptCeiling) return;

    yield* params.onTerminalFailure({
      source,
      day,
      status: outcome.status,
      failedAttempts: outcome.recorded.failedAttempts,
      error: outcome.error.slice(0, 500),
    });
  });

  const allowedScopedYards =
    params.scopedYardCodes !== undefined ? new Set<string>(params.scopedYardCodes) : null;

  const findOutOfScopeYard = (codes: Iterable<string>): string | undefined => {
    if (allowedScopedYards === null) return undefined;

    for (const code of codes) {
      if (!allowedScopedYards.has(code)) return code;
    }

    return undefined;
  };

  const executeAttempt = Effect.gen(function* () {
    let collector = createRunDiagnosticCollector();
    let madeProgressThisAttempt = false;

    const yardsByCode = new Map<string, CensusYard>();
    const keptByYard = new Map<string, Map<string, string>>();
    const vinYardIndex = new Map<string, string>();

    const recordKeptYards = (entries?: readonly CensusKeptYard[]) => {
      for (const { code, vehicles } of entries ?? []) {
        const byVin = keptByYard.get(code) ?? new Map<string, string>();
        keptByYard.set(code, byVin);

        for (const v of vehicles) byVin.set(v.vin, v.reason);
      }
    };

    const serializeKeptYards = (filterCodes?: ReadonlySet<string>): CensusKeptYard[] =>
      [...keptByYard]
        .filter(([code]) => !filterCodes || filterCodes.has(code))
        .sort(([a], [b]) => a.localeCompare(b))
        .flatMap(([code, byVin]) => {
          const [first, ...rest] = [...byVin]
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([vin, reason]): CensusKeptVehicle => ({ vin, reason }));

          return first ? [{ code, vehicles: [first, ...rest] }] : [];
        });

    const yardCodeIntern = new Map<string, string>();
    const observedByKey = new Map<string, { vin: string; locationCode: string }>();
    const streamedParts: StreamedVehiclePartRef[] = [];
    const inMemoryParts: CensusVehicle[][] = [];
    const activeBatch: CensusVehicle[] = [];
    const obsoletePartKeys = new Set<string>();
    const obsoleteCheckpointStatePaths = new Set<string>();
    let checkpointStatePath: string | undefined = undefined;
    let persistedManifestStatePath: string | undefined = undefined;
    let initialTerminalStatePath: string | undefined = undefined;

    const collectTrackedPartKeys = (): string[] => [
      ...streamedParts.map((part) => part.key),
      ...obsoletePartKeys,
    ];

    const collectTrackedCheckpointStateKeys = (excludePath?: string): string[] => {
      const keys = new Set<string>();

      for (const candidate of [
        checkpointStatePath,
        persistedManifestStatePath,
        ...obsoleteCheckpointStatePaths,
      ]) {
        if (
          candidate !== undefined &&
          isR2CheckpointStatePath(candidate) &&
          candidate !== excludePath &&
          candidate !== initialTerminalStatePath
        ) {
          keys.add(candidate);
        }
      }

      return [...keys];
    };

    const deleteCheckpointStatePaths = (paths: readonly string[]) => {
      const unique = [...new Set(paths)].filter(isR2CheckpointStatePath);

      if (unique.length === 0 || !params.checkpointStateStore?.delete) return Effect.void;

      return params.checkpointStateStore.delete(unique);
    };

    const internYardCode = (code: string): string => {
      const existing = yardCodeIntern.get(code);

      if (existing !== undefined) return existing;

      yardCodeIntern.set(code, code);

      return code;
    };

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

    const trackedEnginePrefixes = new Set<string>();

    const trackEarlierEngineCursor = (candidateCursor: ProgressCheckpoint["cursor"]): void => {
      const extracted = extractEngineHostCursorPartsPrefix(candidateCursor, source);

      if (extracted !== null && extracted.day !== day) {
        trackedEnginePrefixes.add(extracted.prefix);
      }
    };

    const collectTrackedEnginePrefixes = (): readonly string[] | undefined =>
      trackedEnginePrefixes.size > 0 ? [...trackedEnginePrefixes] : undefined;

    // External failures mark last_completed_at so the spaced retry policy (>=2h,
    // longer after 403/429) retries until published or the UTC day ends. Our own
    // internal errors resume within minutes without counting toward failed_attempts.
    // Explicit supplier cooldowns leave last_completed_at NULL until reconciled.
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

      if (progressStore && !options?.preserveCheckpoint) {
        const keepAutonomousStatePath =
          params.autonomousClaim !== undefined &&
          status === "held" &&
          checkpointStatePath !== undefined &&
          isR2CheckpointStatePath(checkpointStatePath)
            ? checkpointStatePath
            : undefined;

        const staleStates = collectTrackedCheckpointStateKeys(keepAutonomousStatePath);
        obsoleteCheckpointStatePaths.clear();
        const extraCleanupPrefixes = collectTrackedEnginePrefixes();

        yield* progressStore.clear(day, source, {
          extraPartKeys: collectTrackedPartKeys(),
          ...(extraCleanupPrefixes !== undefined ? { extraCleanupPrefixes } : undefined),
          ...(initialTerminalStatePath !== undefined
            ? { preserveCheckpointStatePaths: [initialTerminalStatePath] }
            : undefined),
        });
        yield* deleteCheckpointStatePaths(staleStates);
        hasIntactCheckpoint = false;
        consecutiveHardDeadlines = 0;
      }

      const completedAt = options?.holdOpen ? null : now;
      const validationRejected = status === "rejected";

      const recorded = yield* recordAttemptStop({
        source,
        day,
        runId,
        completedAt,
        validationRejected,
        error,
        ...(requirePublishedDay ? { requirePublished: true } : undefined),
      });

      const externalFailure = completedAt !== null && countsAsExternalFailure(error);

      if (params.onProviderStatus && (validationRejected || externalFailure))
        yield* params.onProviderStatus("retrying");

      yield* maybeEmitTerminalFailure({
        status,
        error,
        completedAt,
        validationRejected,
        recorded,
      });

      if (completedAt !== null && recorded !== null) {
        yield* notifyAttemptFailure(status, error, completedAt);
      }

      return { source, day, runId, status, error } satisfies SourceRunOutcome;
    });

    const recordInternalFailureOrEscalate = Effect.fnUntraced(function* (
      error: string,
      options?: {
        readonly preserveCheckpoint?: boolean;
        readonly ignoreCrawlProgress?: boolean;
        readonly saveCheckpoint?: () => Effect.Effect<void>;
      },
    ) {
      const priorRetries =
        madeProgressThisAttempt && options?.ignoreCrawlProgress !== true
          ? 0
          : parseConsecutiveInternalRetries(attempt.previousError);

      const nextRetries = priorRetries + 1;
      const classification = classifyIngestionFailure(error);

      if (nextRetries <= MAX_CONSECUTIVE_INTERNAL_RETRIES) {
        const formatted = formatInternalRetryError(error, nextRetries);

        if (options?.saveCheckpoint) {
          yield* Effect.logWarning(
            "Preserving ingestion checkpoint after internal runner/deadline/storage/database error",
            {
              source,
              day,
              runId,
              internalRetry: nextRetries,
              maxInternalRetries: MAX_CONSECUTIVE_INTERNAL_RETRIES,
              error,
            },
          );
          yield* options.saveCheckpoint();

          return yield* stop("held", formatted, { preserveCheckpoint: true });
        }

        return yield* stop(
          "held",
          formatted,
          options?.preserveCheckpoint ? { preserveCheckpoint: true } : undefined,
        );
      }

      const escalated = formatInternalRetryCapExceededError(error);

      yield* Effect.logWarning(
        "Consecutive zero-progress internal retry cap reached; escalating to spaced 2h retry",
        {
          source,
          day,
          runId,
          consecutiveInternalRetries: nextRetries,
          maxInternalRetries: MAX_CONSECUTIVE_INTERNAL_RETRIES,
          error,
        },
      );

      const preserveOnEscalation =
        options?.preserveCheckpoint === true &&
        !(classification.kind === "internal" && classification.reason === "chunk_deadline");

      if (preserveOnEscalation && options?.saveCheckpoint) {
        yield* options.saveCheckpoint();
      }

      return yield* stop(
        "held",
        escalated,
        preserveOnEscalation ? { preserveCheckpoint: true } : undefined,
      );
    });

    const saveTerminalCursor = (
      terminalRunId: string,
      publishedAt: number,
      terminalCursor: TerminalCursorRecord["terminalCursor"],
      terminalStatePath?: string,
    ): Effect.Effect<boolean> =>
      params.onTerminalCursor && terminalCursor !== undefined
        ? params
            .onTerminalCursor({
              version: 1,
              source,
              day,
              runId: terminalRunId,
              publishedAt,
              terminalCursor,
              ...(terminalStatePath !== undefined
                ? { checkpointStatePath: terminalStatePath }
                : undefined),
            })
            .pipe(
              Effect.map((result) => result !== false),
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.interrupt
                  : Effect.logWarning(
                      "Failed to persist terminal cursor; preserving prior terminal checkpoint state",
                      {
                        source,
                        day,
                        runId: terminalRunId,
                        cause: Cause.pretty(cause).slice(0, 500),
                      },
                    ).pipe(Effect.as(false)),
              ),
            )
        : Effect.succeed(false);

    /** Persists the new terminal cursor FIRST, and deletes any superseded prior
     * terminal checkpoint state ONLY AFTER the new terminal cursor is durably
     * confirmed. A failed or skipped cursor save always preserves the prior
     * terminal state so the active cursor never points at deleted R2 state. */
    const finalizePublishedCheckpointState = Effect.fnUntraced(function* (opts: {
      readonly terminalRunId: string;
      readonly completedAt: number;
      readonly terminalCursor: unknown;
      readonly activeStatePath: string | undefined;
      readonly priorTerminalStatePath: string | undefined;
      readonly extraPartKeys?: readonly string[];
      readonly afterTerminalCursorSaved?: Effect.Effect<void> | undefined;
    }) {
      const candidateTerminalStatePath =
        opts.activeStatePath ?? extractPlainR2StatePath(opts.terminalCursor);

      const publishedTerminalStatePath =
        params.onTerminalCursor !== undefined &&
        opts.terminalCursor !== null &&
        opts.terminalCursor !== undefined &&
        candidateTerminalStatePath !== undefined &&
        isR2CheckpointStatePath(candidateTerminalStatePath)
          ? candidateTerminalStatePath
          : undefined;

      const cursorSaved =
        opts.terminalCursor !== null && opts.terminalCursor !== undefined
          ? yield* saveTerminalCursor(
              opts.terminalRunId,
              opts.completedAt,
              opts.terminalCursor,
              publishedTerminalStatePath,
            )
          : false;

      if (opts.afterTerminalCursorSaved !== undefined) {
        yield* opts.afterTerminalCursorSaved;
      }

      const preservePaths: string[] = [];

      if (params.onTerminalCursor !== undefined) {
        if (cursorSaved) {
          if (publishedTerminalStatePath !== undefined) {
            preservePaths.push(publishedTerminalStatePath);
          }
        } else if (
          opts.priorTerminalStatePath !== undefined &&
          isR2CheckpointStatePath(opts.priorTerminalStatePath)
        ) {
          preservePaths.push(opts.priorTerminalStatePath);
          yield* Effect.logWarning(
            "Preserving superseded terminal checkpoint state because saving the new terminal cursor did not succeed",
            {
              source,
              day,
              runId: opts.terminalRunId,
              preservedPath: opts.priorTerminalStatePath,
            },
          );
        }
      }

      const preserveSet = new Set(preservePaths);

      const staleCheckpointStates = collectTrackedCheckpointStateKeys().filter(
        (path) => !preserveSet.has(path),
      );

      if (
        params.onTerminalCursor !== undefined &&
        cursorSaved &&
        opts.priorTerminalStatePath !== undefined &&
        isR2CheckpointStatePath(opts.priorTerminalStatePath) &&
        !preserveSet.has(opts.priorTerminalStatePath)
      ) {
        staleCheckpointStates.push(opts.priorTerminalStatePath);
      }

      if (progressStore) {
        const extraCleanupPrefixes = collectTrackedEnginePrefixes();

        yield* progressStore.clear(day, source, {
          ...(opts.extraPartKeys !== undefined ? { extraPartKeys: opts.extraPartKeys } : undefined),
          ...(extraCleanupPrefixes !== undefined ? { extraCleanupPrefixes } : undefined),
          ...(preservePaths.length > 0
            ? { preserveCheckpointStatePaths: preservePaths }
            : undefined),
        });
      }

      yield* deleteCheckpointStatePaths(staleCheckpointStates);
    });

    const loadCheckpointStateWithRetry = Effect.fnUntraced(function* (path: string) {
      if (!params.checkpointStateStore) {
        return { status: "missing" } satisfies CheckpointStateReadResult;
      }

      for (let attemptIndex = 0; ; attemptIndex += 1) {
        const result = yield* params.checkpointStateStore.load(path);

        if (result.status !== "read_error") return result;

        const delayMs = partIoBackoffMs[attemptIndex];

        if (delayMs === undefined) return result;

        yield* Effect.logWarning("Retrying R2 checkpoint state read after transient error", {
          source,
          day,
          runId,
          path,
          attempt: attemptIndex + 1,
          maxRetries: partIoBackoffMs.length,
          delayMs,
          error: result.message,
        });
        yield* sleep(delayMs);
      }
    });

    const loadPreviousCursorRecordWithRetry = Effect.fnUntraced(function* () {
      if (!params.loadPreviousCursorRecord) {
        return { status: "missing" } satisfies TerminalCursorReadResult;
      }

      for (let attemptIndex = 0; ; attemptIndex += 1) {
        const result = yield* params.loadPreviousCursorRecord();

        if (result.status !== "read_error") return result;

        const delayMs = partIoBackoffMs[attemptIndex];

        if (delayMs === undefined) return result;

        yield* Effect.logWarning("Retrying R2 terminal cursor read after transient error", {
          source,
          day,
          runId,
          attempt: attemptIndex + 1,
          maxRetries: partIoBackoffMs.length,
          delayMs,
          error: result.message,
        });
        yield* sleep(delayMs);
      }
    });

    const saveCheckpointAndPruneObsolete = Effect.fnUntraced(function* (
      checkpoint: ProgressCheckpoint,
    ) {
      if (!progressStore) return false;

      const saved = yield* progressStore.save(checkpoint);

      // Never delete checkpoint.checkpointStatePath when the manifest save fails:
      // pre-staging and post-reopen saves continue on to publish and finalize the
      // terminal cursor pointing at that state, while any orphaned ephemeral state
      // under `checkpoint-state/v1/` is cleaned up by the 7-day lifecycle rule.
      if (saved) {
        hasIntactCheckpoint = true;
        consecutiveHardDeadlines = checkpoint.consecutiveHardDeadlines ?? 0;

        if (obsoletePartKeys.size > 0 && partStore?.deleteParts) {
          const stale = [...obsoletePartKeys];
          obsoletePartKeys.clear();
          yield* partStore.deleteParts(stale);
        }

        if (
          persistedManifestStatePath !== undefined &&
          persistedManifestStatePath !== checkpoint.checkpointStatePath &&
          isR2CheckpointStatePath(persistedManifestStatePath) &&
          persistedManifestStatePath !== initialTerminalStatePath
        ) {
          obsoleteCheckpointStatePaths.add(persistedManifestStatePath);
        }

        persistedManifestStatePath = checkpoint.checkpointStatePath;

        if (obsoleteCheckpointStatePaths.size > 0) {
          const staleStates = [...obsoleteCheckpointStatePaths].filter(
            (path) => path !== checkpoint.checkpointStatePath && path !== initialTerminalStatePath,
          );

          obsoleteCheckpointStatePaths.clear();
          yield* deleteCheckpointStatePaths(staleStates);
        }
      }

      return saved;
    });

    const readPartWithRetry = Effect.fnUntraced(function* (key: string) {
      if (!partStore) return { status: "missing" } satisfies StreamedPartReadResult;

      for (let attemptIndex = 0; ; attemptIndex += 1) {
        const result = yield* partStore.readPart(key);

        if (result.status !== "read_error") return result;

        const delayMs = partIoBackoffMs[attemptIndex];

        if (delayMs === undefined) return result;

        yield* Effect.logWarning("Retrying R2 streamed part read after transient error", {
          source,
          day,
          runId,
          key,
          attempt: attemptIndex + 1,
          maxRetries: partIoBackoffMs.length,
          delayMs,
          error: result.message,
        });
        yield* sleep(delayMs);
      }
    });

    const writePartWithRetry = Effect.fnUntraced(function* (
      key: string,
      vehicles: readonly CensusVehicle[],
    ) {
      if (!partStore) return Result.succeed(undefined);

      for (let attemptIndex = 0; ; attemptIndex += 1) {
        const written = yield* partStore.writePart(key, vehicles).pipe(Effect.result);

        if (Result.isSuccess(written)) return written;

        const delayMs = partIoBackoffMs[attemptIndex];

        if (delayMs === undefined) return written;

        yield* Effect.logWarning("Retrying R2 streamed part write after transient error", {
          source,
          day,
          runId,
          key,
          attempt: attemptIndex + 1,
          maxRetries: partIoBackoffMs.length,
          delayMs,
          error: String(written.failure),
        });
        yield* sleep(delayMs);
      }
    });

    const holdStorageUnavailable = Effect.fnUntraced(function* (
      operation: "read" | "write",
      detail: string,
    ) {
      const priorDeferrals = parseStorageUnavailableDeferrals(attempt.previousError);

      const deferralCapAlreadyExhausted =
        parseConsecutiveInternalRetries(attempt.previousError) > 0;

      if (
        !deferralCapAlreadyExhausted &&
        priorDeferrals < MAX_STORAGE_UNAVAILABLE_DEFERRALS &&
        attempt.attempts < MAX_CHECKPOINT_ATTEMPTS_PER_DAY
      ) {
        const nextDeferral = priorDeferrals + 1;

        yield* Effect.logWarning(
          `Deferring ingestion after persistent R2 part ${operation} error`,
          {
            source,
            day,
            runId,
            operation,
            deferral: nextDeferral,
            maxDeferrals: MAX_STORAGE_UNAVAILABLE_DEFERRALS,
            error: detail,
          },
        );

        return yield* stop(
          "held",
          formatStorageUnavailableCooldownError(nextDeferral, STORAGE_UNAVAILABLE_COOLDOWN_MS),
          { preserveCheckpoint: true },
        );
      }

      yield* Effect.logWarning(
        `R2 part ${operation} deferral cap reached; recording held failure`,
        {
          source,
          day,
          runId,
          operation,
          deferrals: priorDeferrals,
          maxDeferrals: MAX_STORAGE_UNAVAILABLE_DEFERRALS,
          attempts: attempt.attempts,
          error: detail,
        },
      );

      return yield* recordInternalFailureOrEscalate(detail, {
        preserveCheckpoint: true,
        ignoreCrawlProgress: true,
      });
    });

    // Retryable database failures say nothing about the crawl, so its checkpoint stays:
    // the first passes retry via the 15s checkpoint resume, then progressive internal
    // database retries before escalating to spaced 2h retries. Non-retryable SQL errors
    // (constraint, syntax, authorization, authentication) are treated as external failures
    // immediately so they wait 2h, increment failed_attempts, and alert on the 3rd failure.
    const holdPublish = Effect.fnUntraced(function* (
      failure: SqlError,
      checkpoint: ProgressCheckpoint,
    ) {
      if (!failure.reason.isRetryable) {
        const detail = `Non-retryable SQL error (${failure.reason._tag}): ${String(failure)}`;

        yield* Effect.logWarning(
          "Holding a finished crawl after a non-retryable database failure",
          {
            source,
            day,
            runId,
            reason: failure.reason._tag,
            error: detail,
          },
        );

        if (!progressStore) return yield* stop("held", detail);

        yield* saveCheckpointAndPruneObsolete(checkpoint);

        return yield* stop("held", detail, { preserveCheckpoint: true });
      }

      const failures = (checkpoint.consecutiveCooldowns ?? 0) + 1;

      yield* Effect.logWarning("Holding a finished crawl after a database failure", {
        source,
        day,
        runId,
        failures,
        reason: failure.reason._tag,
        error: String(failure),
      });

      if (!progressStore) {
        return yield* recordInternalFailureOrEscalate(String(failure), {
          preserveCheckpoint: false,
          ignoreCrawlProgress: true,
        });
      }

      yield* saveCheckpointAndPruneObsolete({ ...checkpoint, consecutiveCooldowns: failures });

      if (failures <= MAX_CONSECUTIVE_ZERO_PROGRESS_COOLDOWNS) {
        return yield* stop("held", CHECKPOINT_RESUME_ERROR, { preserveCheckpoint: true });
      }

      return yield* recordInternalFailureOrEscalate(String(failure), {
        preserveCheckpoint: true,
        ignoreCrawlProgress: true,
      });
    });

    const flushActiveBatch = Effect.fnUntraced(function* () {
      if (activeBatch.length === 0) return;

      const batch = activeBatch.splice(0, MAX_VEHICLES_PER_PART);

      if (partStore) {
        const ordinal = streamedParts.length;
        const part = buildVehicleCensusPart(ordinal, batch);
        const sha256 = censusPartDigest(part);
        const key = progressStreamedPartKey({ day, source, runId, ordinal, sha256 });

        const written = yield* writePartWithRetry(key, batch);

        if (Result.isFailure(written)) {
          activeBatch.unshift(...batch);

          return yield* Effect.fail(written.failure);
        }

        streamedParts.push({
          key,
          ordinal,
          vehicleCount: batch.length,
          sha256,
        });

        return;
      }

      inMemoryParts.push(batch);
    });

    let raw = 0;
    let pagesProcessed = 0;
    let processed = 0;
    let rejected = 0;
    let reportedDuplicates = 0;
    let cursor: unknown = undefined;
    let checkpointState: unknown = undefined;
    let consecutiveCooldowns = 0;
    let batchContinuation: ChunkRequest["batchContinuation"] = undefined;
    let batchSlices = 0;
    let recordingChunkSeq = 0;
    let completed = false;
    let resumedPublish: CensusIdentity | null = null;
    let publishFailures = 0;
    let crawlStartedAt = startedAt;
    let resumedFromCheckpoint = false;
    let expiredRestartUsed = attempt.previousError === EXPIRED_LIFETIME_RESTART_ERROR;

    let resumed = publishedCheckpoint;
    publishedCheckpoint = null;

    if (progressStore && !resumed) {
      const loaded = yield* loadCheckpointWithRetry(day, source);

      switch (loaded.status) {
        case "read_error":
          return yield* holdStorageUnavailable(
            "read",
            `Failed to read progress checkpoint for ${source} (${day}) from R2: ${loaded.message}`,
          );
        case "corrupt":
          yield* Effect.logWarning(
            "Ignoring corrupt progress checkpoint in R2; starting crawl fresh",
            {
              source,
              day,
              runId,
              reason: loaded.reason,
            },
          );
          break;
        case "missing":
          break;
        case "found":
          resumed = loaded.checkpoint;
          break;
      }
    }

    if (progressStore && !resumed && resumeDays > 0 && publishedRunId === null) {
      const adopted = yield* adoptEarlierProgress(
        progressStore,
        loadCheckpointWithRetry,
        day,
        source,
        resumeDays,
        startedAt,
        maxCrawlAgeMs,
      );

      if (adopted.status === "read_error") {
        return yield* holdStorageUnavailable(
          "read",
          `Failed to read carried-over progress checkpoint for ${source} (${day}) from R2: ${adopted.message}`,
        );
      }

      if (adopted.status === "found") resumed = adopted.checkpoint;
    }

    if (resumed && resumed.source === source && resumed.day === day) {
      trackEarlierEngineCursor(resumed.cursor);
    }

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

        if (progressStore) {
          const extraCleanupPrefixes = collectTrackedEnginePrefixes();

          yield* progressStore.clear(
            day,
            source,
            extraCleanupPrefixes !== undefined ? { extraCleanupPrefixes } : undefined,
          );
        }

        resumed = null;
      }
    }

    if (resumed && resumed.source === source && resumed.day === day) {
      hasIntactCheckpoint = true;
      consecutiveHardDeadlines = resumed.consecutiveHardDeadlines ?? 0;
    }

    const isDeferredPublishCheckpoint =
      resumed !== null &&
      resumed.source === source &&
      resumed.day === day &&
      resumed.pendingPublish !== undefined &&
      resumed.pendingPublish.source === source &&
      resumed.pendingPublish.day === day &&
      (resumed.version === 2 ? resumed.staged === true : resumed.yards.length === 0);

    if (isDeferredPublishCheckpoint && resumed && resumed.pendingPublish) {
      const pending = resumed;
      const pendingPublish = resumed.pendingPublish;
      const terminalCursor = resumed.cursor;
      const pendingOrigin = checkpointCrawlStartedAt(pending);
      collector = createRunDiagnosticCollector(resumed.diagnostics);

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
            !expiredRestartUsed
              ? EXPIRED_LIFETIME_RESTART_ERROR
              : `Crawl exceeded ${Math.round((maxCrawlAgeMs ?? MAX_SINGLE_DAY_RESUME_CRAWL_AGE_MS) / 3_600_000)}-hour age limit before publish; cleared stale checkpoint to restart fresh.`,
          );
        }
      }

      const preDeferredPublishMs = yield* Clock.currentTimeMillis;

      if (
        resolvePublishLockTimeoutMs(preDeferredPublishMs) === null &&
        progressStore !== undefined
      ) {
        yield* Effect.logWarning(
          "Deferring staged publish because remaining time before hard deadline is below buffer",
          {
            source,
            day,
            runId,
            pendingRunId: pendingPublish.runId,
            nowMs: preDeferredPublishMs,
            hardDeadlineMs,
          },
        );

        return yield* stop("held", CHECKPOINT_RESUME_ERROR, { preserveCheckpoint: true });
      }

      // Serialize the deferred priorAccepted check + publishSourceCensus commit so
      // concurrent lanes never contend inside `publishSourceCensus`, and a cross-source
      // VIN transfer by a sibling publish cleanly triggers a re-open from preserved R2 parts.
      const deferredStep = yield* runPublish(
        Effect.gen(function* () {
          const publishNowMs = yield* Clock.currentTimeMillis;
          const lockTimeoutMs = resolvePublishLockTimeoutMs(publishNowMs);

          if (lockTimeoutMs === null && progressStore !== undefined) {
            return { kind: "deferred_deadline" as const };
          }

          const opened = yield* readSourceCensusPlan(pendingPublish);

          if (
            pending.version === 2 &&
            pending.yards.length > 0 &&
            publishedRunId !== pendingPublish.runId
          ) {
            if (!opened) return { kind: "reopen" as const };

            const currentPrior = yield* scopedSourcePrior(source, opened.yards);

            if (currentPrior !== opened.priorAccepted) return { kind: "reopen" as const };
          }

          const receipt = yield* saveCensus(pendingPublish, saveOptions(lockTimeoutMs));

          const completedAt = yield* Clock.currentTimeMillis;

          const acceptedYardCodes = new Set(
            opened !== null
              ? opened.yards.filter((y) => y.disposition === "accepted").map((y) => y.code)
              : pending.yards.map((y) => y.code),
          );

          return { kind: "published" as const, receipt, completedAt, acceptedYardCodes };
        }),
      ).pipe(Effect.result);

      if (Result.isFailure(deferredStep)) {
        if (isSqlError(deferredStep.failure)) {
          if (isLockTimeoutError(deferredStep.failure) && progressStore !== undefined) {
            yield* Effect.logWarning(
              "Deferred publish timed out waiting for Postgres lock; keeping deferred checkpoint for next tick",
              {
                source,
                day,
                runId,
                pendingRunId: pendingPublish.runId,
                error: String(deferredStep.failure),
              },
            );

            return yield* stop("held", CHECKPOINT_RESUME_ERROR, { preserveCheckpoint: true });
          }

          return yield* holdPublish(deferredStep.failure, pending);
        }

        return yield* stop("rejected", String(deferredStep.failure));
      }

      if (deferredStep.success.kind === "deferred_deadline") {
        yield* Effect.logWarning(
          "Deferring staged publish after lock wait because remaining time before hard deadline is below buffer",
          {
            source,
            day,
            runId,
            pendingRunId: pendingPublish.runId,
            hardDeadlineMs,
          },
        );

        return yield* stop("held", CHECKPOINT_RESUME_ERROR, { preserveCheckpoint: true });
      }

      if (deferredStep.success.kind === "published") {
        resumed = null;
        const { receipt, completedAt, acceptedYardCodes } = deferredStep.success;

        const recorded = yield* recordAttemptPublished({
          source,
          day,
          runId,
          completedAt,
          ...(requirePublishedDay ? { requirePublished: true } : undefined),
        }).pipe(Effect.result);

        if (Result.isFailure(recorded))
          return isSqlError(recorded.failure)
            ? yield* holdPublish(recorded.failure, pending)
            : yield* stop("rejected", String(recorded.failure));

        if (params.yardDropGuardStore !== undefined && acceptedYardCodes.size > 0) {
          const currentFlags = yield* params.yardDropGuardStore.load(source);
          const nextFlags = pruneExpiredDropFlags(currentFlags, day);
          let changed = nextFlags.size !== Object.keys(currentFlags).length;

          for (const code of acceptedYardCodes) {
            if (nextFlags.delete(code)) changed = true;
          }

          if (changed)
            yield* params.yardDropGuardStore.save(
              source,
              Object.fromEntries(nextFlags),
              completedAt,
            );
        }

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
        yield* finalizePublishedCheckpointState({
          terminalRunId: pendingPublish.runId,
          completedAt,
          terminalCursor,
          activeStatePath: pending.checkpointStatePath,
          priorTerminalStatePath: pending.previousTerminalStatePath,
        });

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
    }

    if (resumed && resumed.source === source && resumed.day === day) {
      for (const yard of resumed.yards) yardsByCode.set(yard.code, yard);
      recordKeptYards(resumed.keptYards);

      for (const obs of resumed.observed) observedByKey.set(`${obs.locationCode}\0${obs.vin}`, obs);

      if (resumed.version === 2) {
        for (const group of resumed.vinYards) {
          const locationCode = internYardCode(group.locationCode);

          for (const vin of group.vins) vinYardIndex.set(vin, locationCode);
        }

        for (const part of resumed.streamedParts) streamedParts.push(part);

        for (const vehicle of resumed.vehicles) {
          if (vinYardIndex.has(vehicle.vin)) continue;

          vinYardIndex.set(vehicle.vin, internYardCode(vehicle.locationCode));
          activeBatch.push(vehicle);

          if (activeBatch.length >= MAX_VEHICLES_PER_PART) {
            const flushed = yield* flushActiveBatch().pipe(Effect.result);

            if (Result.isFailure(flushed)) {
              return yield* holdStorageUnavailable(
                "write",
                `Failed to write streamed census part to R2 while resuming checkpoint: ${String(flushed.failure)}`,
              );
            }
          }
        }
      } else {
        for (const vehicle of resumed.vehicles) {
          if (vinYardIndex.has(vehicle.vin)) continue;

          vinYardIndex.set(vehicle.vin, internYardCode(vehicle.locationCode));
          activeBatch.push(vehicle);

          if (activeBatch.length >= MAX_VEHICLES_PER_PART) {
            const flushed = yield* flushActiveBatch().pipe(Effect.result);

            if (Result.isFailure(flushed)) {
              return yield* holdStorageUnavailable(
                "write",
                `Failed to write streamed census part to R2 while upgrading legacy checkpoint: ${String(flushed.failure)}`,
              );
            }
          }
        }
      }

      raw = resumed.raw;
      pagesProcessed = resumed.pagesProcessed;
      processed = resumed.processed;
      rejected = resumed.rejected;
      reportedDuplicates = resumed.reportedDuplicates;
      cursor = resumed.cursor;
      checkpointState = resumed.checkpointState;
      checkpointStatePath = resumed.checkpointStatePath ?? extractPlainR2StatePath(resumed.cursor);
      persistedManifestStatePath = checkpointStatePath;
      initialTerminalStatePath =
        resumed.previousTerminalStatePath !== undefined &&
        isR2CheckpointStatePath(resumed.previousTerminalStatePath)
          ? resumed.previousTerminalStatePath
          : undefined;
      consecutiveCooldowns = resumed.consecutiveCooldowns ?? 0;
      crawlStartedAt = checkpointCrawlStartedAt(resumed) ?? startedAt;
      resumedFromCheckpoint = cursor !== undefined;

      if (resumed.expiredRestartUsed) expiredRestartUsed = true;

      collector = createRunDiagnosticCollector(resumed.diagnostics);

      if (resumed.pendingPublish) {
        completed = true;
        publishFailures = consecutiveCooldowns;
        cursor = resumed.cursor ?? undefined;

        if (resumed.version === 1 && partStore !== null) {
          // Upgrading a pre-deploy v1 held crawl into streamed v2: a committed
          // inline publish whose reply was lost keeps its identity, while an
          // uncommitted v1 crawl re-opens cleanly under the streamed v2 layout.
          resumedPublish =
            publishedRunId === resumed.pendingPublish.runId ? resumed.pendingPublish : null;
        } else {
          // An unplaced VIN means the crawl was held before its census was sealed.
          resumedPublish = resumed.observed.some((o) => o.locationCode === UNPLACED_LOCATION)
            ? null
            : resumed.pendingPublish;
        }
      } else if (resumed.crawlCompleted) {
        completed = true;
        cursor = resumed.cursor ?? undefined;
      }
    }

    // Release checkpoint arrays before entering the chunk loop to keep Worker RSS low.
    resumed = null;

    let initialPreviousCursor: unknown = undefined;

    if (!completed && cursor === undefined) {
      if (params.loadPreviousCursorRecord !== undefined) {
        const loaded = yield* loadPreviousCursorRecordWithRetry();

        switch (loaded.status) {
          case "found": {
            initialPreviousCursor = loaded.record.terminalCursor;

            const candidatePath =
              loaded.record.checkpointStatePath ??
              extractPlainR2StatePath(loaded.record.terminalCursor);

            if (candidatePath !== undefined && isR2CheckpointStatePath(candidatePath)) {
              initialTerminalStatePath = candidatePath;
            }

            break;
          }

          case "missing":
            break;
          case "read_error":
            return yield* holdStorageUnavailable(
              "read",
              `Failed to read terminal cursor for ${source} (${day}) from R2: ${loaded.message}`,
            );
          case "corrupt":
            return yield* holdStorageUnavailable(
              "read",
              `Corrupt terminal cursor for ${source} (${day}) in R2: ${loaded.reason}`,
            );
        }
      } else if (params.loadPreviousCursor !== undefined) {
        initialPreviousCursor = yield* params.loadPreviousCursor();
        initialTerminalStatePath = extractPlainR2StatePath(initialPreviousCursor);
      }
    }

    let postgresSourceContext: unknown = undefined;

    if (!completed && params.loadSourceContext !== undefined) {
      const loadContext = params.loadSourceContext;
      let contextLoaded = false;
      let lastContextError = "";

      for (let attemptIndex = 0; ; attemptIndex += 1) {
        const result = yield* loadContext().pipe(
          Effect.matchCause({
            onFailure: (cause) => ({
              ok: false as const,
              interrupted: Cause.hasInterruptsOnly(cause),
              message: Cause.pretty(cause).slice(0, 500),
            }),
            onSuccess: (value) => ({ ok: true as const, value }),
          }),
        );

        if (result.ok) {
          postgresSourceContext = result.value;
          contextLoaded = true;
          break;
        }

        if (result.interrupted) return yield* Effect.interrupt;

        lastContextError = result.message;
        const delayMs = partIoBackoffMs[attemptIndex];

        if (delayMs === undefined) break;

        yield* Effect.logWarning("Retrying Postgres source crawl context load after error", {
          source,
          day,
          runId,
          attempt: attemptIndex + 1,
          maxRetries: partIoBackoffMs.length,
          delayMs,
          error: result.message,
        });
        yield* sleep(delayMs);
      }

      if (!contextLoaded) {
        if (REQUIRED_POSTGRES_CONTEXT_SOURCES.has(source)) {
          return yield* holdStorageUnavailable(
            "read",
            `Failed to load required Postgres crawl context for ${source} after retries: ${lastContextError}`,
          );
        }

        yield* Effect.logWarning("Proceeding without optional Postgres source crawl context", {
          source,
          day,
          runId,
          error: lastContextError,
        });
      }
    }

    let autorecyclerOrgs: AutorecyclerOrgGeoRecord[] | undefined = undefined;

    if (
      !completed &&
      source === "autorecycler" &&
      postgresSourceContext === undefined &&
      params.autorecyclerOrgGeoStore !== undefined
    ) {
      autorecyclerOrgs = [...(yield* params.autorecyclerOrgGeoStore.load())];
    }

    let weberbrothersEntries: Record<string, WeberbrothersDetailCacheEntry> | undefined = undefined;
    let weberbrothersPackedContext: string | undefined = undefined;

    if (
      !completed &&
      source === "weberbrothers" &&
      postgresSourceContext === undefined &&
      params.weberbrothersDetailCacheStore !== undefined
    ) {
      const weberStore = params.weberbrothersDetailCacheStore;
      let loadedEntries: WeberbrothersDetailCacheMap | null = null;
      let lastWeberError = "";

      for (let attemptIndex = 0; ; attemptIndex += 1) {
        const result = yield* weberStore.load(startedAt).pipe(
          Effect.catchCause((cause): Effect.Effect<WeberbrothersDetailCacheReadResult> =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.succeed({
                  status: "read_error",
                  message: Cause.pretty(cause).slice(0, 500),
                }),
          ),
        );

        if (result.status === "found") {
          loadedEntries = result.entries;
          break;
        }

        if (result.status === "missing") {
          loadedEntries = {};
          break;
        }

        lastWeberError = result.status === "corrupt" ? result.reason : result.message;
        const delayMs = partIoBackoffMs[attemptIndex];

        if (delayMs === undefined) break;

        yield* Effect.logWarning("Retrying Weber Brothers R2 detail cache load after error", {
          source,
          day,
          runId,
          status: result.status,
          attempt: attemptIndex + 1,
          maxRetries: partIoBackoffMs.length,
          delayMs,
          error: lastWeberError,
        });
        yield* sleep(delayMs);
      }

      if (loadedEntries === null) {
        return yield* holdStorageUnavailable(
          "read",
          `Failed to load Weber Brothers detail cache from R2 after retries: ${lastWeberError}`,
        );
      }

      weberbrothersEntries = { ...loadedEntries };
      weberbrothersPackedContext = packContextData({
        kind: "weberbrothers",
        entries: weberbrothersEntries,
      });
    }

    let urgiisSeedContextData: string | undefined = undefined;

    if (
      !completed &&
      source === "urgiis" &&
      cursor === undefined &&
      params.loadUrgiisCensusSeeds !== undefined
    ) {
      const seeds = yield* params.loadUrgiisCensusSeeds();

      if (Object.keys(seeds).length > 0) {
        urgiisSeedContextData = packContextData({
          kind: "urgiis",
          censusSeeds: seeds,
        });
      }
    }

    const isMeteredKernel = METERED_KERNEL_SOURCES.has(source);
    let kernelUsageMonthLoaded: string | null = null;
    let kernelUsageEntries: readonly KernelUsageEvent[] = [];

    const loadKernelUsageForPass = Effect.fnUntraced(function* (nowMs: number) {
      if (!isMeteredKernel || !params.kernelUsageStore) return { ok: true as const };

      const month = kernelUsageMonth(nowMs);

      if (kernelUsageMonthLoaded === month) return { ok: true as const };

      const store = params.kernelUsageStore;

      for (let attemptIndex = 0; ; attemptIndex += 1) {
        const result = yield* store.load(source, month).pipe(
          Effect.catchCause((cause): Effect.Effect<KernelUsageLedgerReadResult> =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.succeed({
                  status: "read_error",
                  message: Cause.pretty(cause).slice(0, 500),
                }),
          ),
        );

        if (result.status === "found") {
          kernelUsageEntries = result.entries;
          kernelUsageMonthLoaded = month;

          return { ok: true as const };
        }

        if (result.status === "missing") {
          kernelUsageEntries = [];
          kernelUsageMonthLoaded = month;

          return { ok: true as const };
        }

        if (result.status === "corrupt") {
          return {
            ok: false as const,
            detail: `Kernel usage ledger (${source}/${month}) in R2 is corrupt: ${result.reason}. Refusing Kernel browser allocation and preserving stored ledger.`,
          };
        }

        const delayMs = partIoBackoffMs[attemptIndex];

        if (delayMs === undefined) {
          return {
            ok: false as const,
            detail: `Failed to read Kernel usage ledger (${source}/${month}) from R2 after retries: ${result.message}. Refusing Kernel browser allocation and preserving stored ledger.`,
          };
        }

        yield* Effect.logWarning(
          "Retrying Kernel usage ledger read from R2 after transient error",
          {
            source,
            day,
            runId,
            month,
            attempt: attemptIndex + 1,
            maxRetries: partIoBackoffMs.length,
            delayMs,
            error: result.message,
          },
        );
        yield* sleep(delayMs);
      }
    });

    /** Saves `events` to the ledger of the month each started in. */
    const mergeKernelUsage = Effect.fnUntraced(function* (
      store: KernelUsageLedgerStore,
      events: readonly KernelUsageEvent[],
    ) {
      const byMonth = new Map<string, KernelUsageEvent[]>();

      for (const event of events) {
        const month = kernelUsageMonth(event.startedAt);
        const bucket = byMonth.get(month) ?? [];
        bucket.push(event);
        byMonth.set(month, bucket);
      }

      for (const [month, rows] of byMonth) {
        yield* store.merge(source, month, rows);
      }

      return byMonth;
    });

    const recordChunkR2StateUpdates = Effect.fnUntraced(function* (
      chunk: ChunkResponse,
      nowMs: number,
    ) {
      if (
        isMeteredKernel &&
        params.kernelUsageStore &&
        kernelUsageMonthLoaded !== null &&
        chunk.kernelUsageEvents !== undefined &&
        chunk.kernelUsageEvents.length > 0
      ) {
        const byMonth = yield* mergeKernelUsage(params.kernelUsageStore, chunk.kernelUsageEvents);
        const activeMonth = kernelUsageMonth(nowMs);
        const activeEvents = byMonth.get(activeMonth);

        if (activeEvents && activeEvents.length > 0) {
          const byId = new Map<string, KernelUsageEvent>(
            kernelUsageEntries.map((entry) => [entry.id, entry]),
          );

          for (const event of activeEvents) {
            const prior = byId.get(event.id);

            byId.set(
              event.id,
              prior ? { ...prior, ...event, endedAt: event.endedAt ?? prior.endedAt } : event,
            );
          }

          kernelUsageEntries = [...byId.values()].sort((a, b) => a.startedAt - b.startedAt);
          kernelUsageMonthLoaded = activeMonth;
        }
      }

      if (
        source === "autorecycler" &&
        params.autorecyclerOrgGeoStore &&
        chunk.autorecyclerOrgGeoUpdates !== undefined &&
        chunk.autorecyclerOrgGeoUpdates.length > 0
      ) {
        yield* params.autorecyclerOrgGeoStore.merge(chunk.autorecyclerOrgGeoUpdates);

        if (autorecyclerOrgs !== undefined) {
          const byOrg = new Map<string, AutorecyclerOrgGeoRecord>(
            autorecyclerOrgs.map((org) => [org.orgLookup, org]),
          );

          for (const update of chunk.autorecyclerOrgGeoUpdates) {
            byOrg.set(update.orgLookup, update);
          }

          autorecyclerOrgs = [...byOrg.values()];
        }
      }

      if (
        source === "weberbrothers" &&
        params.weberbrothersDetailCacheStore &&
        chunk.weberbrothersDetailUpdates !== undefined &&
        Object.keys(chunk.weberbrothersDetailUpdates).length > 0
      ) {
        yield* params.weberbrothersDetailCacheStore.merge(chunk.weberbrothersDetailUpdates, nowMs);

        if (weberbrothersEntries !== undefined) {
          for (const [postId, entry] of Object.entries(chunk.weberbrothersDetailUpdates)) {
            weberbrothersEntries[postId] = entry;
          }

          weberbrothersPackedContext = packContextData({
            kind: "weberbrothers",
            entries: weberbrothersEntries,
          });
        }
      }
    });

    const resetCrawlState = Effect.fnUntraced(function* () {
      for (const part of streamedParts) obsoletePartKeys.add(part.key);

      if (
        checkpointStatePath !== undefined &&
        isR2CheckpointStatePath(checkpointStatePath) &&
        checkpointStatePath !== initialTerminalStatePath
      ) {
        if (checkpointStatePath === persistedManifestStatePath) {
          obsoleteCheckpointStatePaths.add(checkpointStatePath);
        } else {
          yield* deleteCheckpointStatePaths([checkpointStatePath]);
        }
      }

      checkpointStatePath = undefined;
      checkpointState = undefined;
      streamedParts.length = 0;
      inMemoryParts.length = 0;
      activeBatch.length = 0;
      yardsByCode.clear();
      keptByYard.clear();
      vinYardIndex.clear();
      yardCodeIntern.clear();
      observedByKey.clear();
      pagesProcessed = 0;
      raw = 0;
      processed = 0;
      rejected = 0;
      reportedDuplicates = 0;
      resumedPublish = null;
      publishFailures = 0;
      crawlStartedAt = yield* Clock.currentTimeMillis;
      collector.reset();
    });

    const absorbChunk = Effect.fnUntraced(function* (chunk: ChunkResponse) {
      if (chunk.restart) yield* resetCrawlState();

      collector.recordChunk(chunk);

      for (const yard of chunk.yards) yardsByCode.set(yard.code, yard);
      recordKeptYards(chunk.keptYards);

      for (const vehicle of chunk.vehicles) {
        if (vinYardIndex.has(vehicle.vin)) continue;

        vinYardIndex.set(vehicle.vin, internYardCode(vehicle.locationCode));
        activeBatch.push(vehicle);

        if (activeBatch.length >= MAX_VEHICLES_PER_PART) {
          yield* flushActiveBatch();
        }
      }

      for (const obs of chunk.observedVins) {
        const existingLocation = vinYardIndex.get(obs.vin);

        if (existingLocation === obs.locationCode) continue;

        observedByKey.set(`${obs.locationCode}\0${obs.vin}`, obs);
      }

      pagesProcessed += chunk.pagesProcessed;
      raw += chunk.raw;
      processed += chunk.processed;
      rejected += chunk.rejected;
      reportedDuplicates += chunk.duplicateVehicles;
      cursor = chunk.cursor;
      trackEarlierEngineCursor(chunk.cursor);

      if (
        chunk.checkpointStatePath !== undefined &&
        isR2CheckpointStatePath(chunk.checkpointStatePath)
      ) {
        const previousPath = checkpointStatePath;

        if (params.checkpointStateStore && isString(chunk.checkpointState)) {
          // Prune any intermediate intra-pass checkpoint-state object that is
          // neither referenced by the last saved R2 manifest nor the prior
          // published terminal cursor, keeping <= 2 objects in R2 at all times.
          if (
            previousPath !== undefined &&
            previousPath !== chunk.checkpointStatePath &&
            isR2CheckpointStatePath(previousPath) &&
            previousPath !== persistedManifestStatePath &&
            previousPath !== initialTerminalStatePath
          ) {
            yield* deleteCheckpointStatePaths([previousPath]);
          }

          yield* params.checkpointStateStore.save(chunk.checkpointStatePath, chunk.checkpointState);

          // If the superseded object IS referenced by the last saved manifest,
          // keep it alive until the next manifest save commits in R2.
          if (
            previousPath !== undefined &&
            previousPath !== chunk.checkpointStatePath &&
            isR2CheckpointStatePath(previousPath) &&
            previousPath === persistedManifestStatePath &&
            previousPath !== initialTerminalStatePath
          ) {
            obsoleteCheckpointStatePaths.add(previousPath);
          }

          checkpointStatePath = chunk.checkpointStatePath;
          checkpointState = chunk.checkpointState;
        } else if (chunk.checkpointState !== undefined) {
          checkpointStatePath = chunk.checkpointStatePath;
          checkpointState = chunk.checkpointState;
        } else {
          // Container explicitly carried forward an unchanged R2 checkpointStatePath
          // without re-emitting the payload (and without forcing the Worker to
          // gunzip the cursor).
          if (previousPath !== chunk.checkpointStatePath) {
            if (
              previousPath !== undefined &&
              isR2CheckpointStatePath(previousPath) &&
              previousPath !== initialTerminalStatePath
            ) {
              obsoleteCheckpointStatePaths.add(previousPath);
            }

            checkpointStatePath = chunk.checkpointStatePath;

            if (chunk.checkpointStatePath !== initialTerminalStatePath) {
              checkpointState = undefined;
            }
          }
        }
      } else if (chunk.checkpointState !== undefined) {
        checkpointState = chunk.checkpointState;
      } else {
        const nextCursorStatePath =
          chunk.checkpointStatePath !== undefined
            ? undefined
            : extractPlainR2StatePath(chunk.cursor);

        if (nextCursorStatePath === undefined || nextCursorStatePath !== checkpointStatePath) {
          if (
            checkpointStatePath !== undefined &&
            isR2CheckpointStatePath(checkpointStatePath) &&
            checkpointStatePath !== initialTerminalStatePath
          ) {
            obsoleteCheckpointStatePaths.add(checkpointStatePath);
          }

          checkpointStatePath = nextCursorStatePath;
          checkpointState = undefined;
        }
      }
    });

    const takeCheckpoint = (options?: {
      readonly crawlCompleted?: boolean;
    }): ProgressCheckpoint => {
      const yards = [...yardsByCode.values()];
      yardsByCode.clear();
      const keptYards = serializeKeptYards();
      keptByYard.clear();
      const observed = [...observedByKey.values()];
      observedByKey.clear();
      const checkpointDiagnostics = collector.toCheckpoint();
      const crawlCompleted = options?.crawlCompleted === true;
      const checkpointCursor = crawlCompleted ? (cursor ?? null) : cursor;

      if (partStore) {
        const pendingVehicles = [...activeBatch];
        const activeVins = new Set(pendingVehicles.map((vehicle) => vehicle.vin));
        const vinYards = buildVinYards(vinYardIndex, activeVins);
        activeBatch.length = 0;
        vinYardIndex.clear();
        yardCodeIntern.clear();

        const baseCheckpoint: ProgressCheckpointV2 = {
          version: 2,
          source,
          day,
          crawlStartedAt,
          cursor: checkpointCursor,
          ...(crawlCompleted ? { crawlCompleted: true } : undefined),
          pagesProcessed,
          raw,
          processed,
          rejected,
          reportedDuplicates,
          yards,
          ...(keptYards.length > 0 ? { keptYards } : undefined),
          vehicles: pendingVehicles,
          observed,
          streamedParts: [...streamedParts],
          vinYards,
          ...(expiredRestartUsed ? { expiredRestartUsed: true } : undefined),
        };

        const withState =
          checkpointStatePath !== undefined
            ? { ...baseCheckpoint, checkpointStatePath }
            : checkpointState !== undefined
              ? { ...baseCheckpoint, checkpointState }
              : baseCheckpoint;

        const withPriorTerminal =
          initialTerminalStatePath !== undefined
            ? { ...withState, previousTerminalStatePath: initialTerminalStatePath }
            : withState;

        const withCooldowns =
          consecutiveCooldowns > 0
            ? { ...withPriorTerminal, consecutiveCooldowns }
            : withPriorTerminal;

        return checkpointDiagnostics !== undefined
          ? { ...withCooldowns, diagnostics: checkpointDiagnostics }
          : withCooldowns;
      }

      const vehicles: CensusVehicle[] = [];

      for (const part of inMemoryParts) {
        for (const vehicle of part) vehicles.push(vehicle);
      }

      for (const vehicle of activeBatch) vehicles.push(vehicle);

      inMemoryParts.length = 0;
      activeBatch.length = 0;
      vinYardIndex.clear();
      yardCodeIntern.clear();

      const baseCheckpoint: ProgressCheckpointV1 = {
        version: 1,
        source,
        day,
        crawlStartedAt,
        cursor: checkpointCursor,
        ...(crawlCompleted ? { crawlCompleted: true } : undefined),
        pagesProcessed,
        raw,
        processed,
        rejected,
        reportedDuplicates,
        yards,
        ...(keptYards.length > 0 ? { keptYards } : undefined),
        vehicles,
        observed,
        ...(expiredRestartUsed ? { expiredRestartUsed: true } : undefined),
      };

      const withState =
        checkpointStatePath !== undefined
          ? { ...baseCheckpoint, checkpointStatePath }
          : checkpointState !== undefined
            ? { ...baseCheckpoint, checkpointState }
            : baseCheckpoint;

      const withPriorTerminal =
        initialTerminalStatePath !== undefined
          ? { ...withState, previousTerminalStatePath: initialTerminalStatePath }
          : withState;

      const withCooldowns =
        consecutiveCooldowns > 0
          ? { ...withPriorTerminal, consecutiveCooldowns }
          : withPriorTerminal;

      return checkpointDiagnostics !== undefined
        ? { ...withCooldowns, diagnostics: checkpointDiagnostics }
        : withCooldowns;
    };

    const forgiveExpiredCheckpoint = (errorMessage: string) => {
      if (
        progressStore === undefined ||
        !resumedFromCheckpoint ||
        expiredRestartUsed ||
        !EXPIRED_CENSUS_LIFETIME_RE.test(errorMessage)
      ) {
        return null;
      }

      return Effect.logWarning(
        "Discarding expired checkpoint after census lifetime error; scheduling fresh restart",
        { source, day, runId, error: errorMessage },
      ).pipe(Effect.andThen(stop("held", EXPIRED_LIFETIME_RESTART_ERROR)));
    };

    let completedChunks = 0;

    while (!completed && completedChunks < maxChunks) {
      if (
        batchContinuation === undefined &&
        params.shouldDrain !== undefined &&
        (yield* params.shouldDrain())
      ) {
        if (progressStore && cursor !== undefined) {
          if (completedChunks > 0) {
            yield* saveCheckpointAndPruneObsolete(takeCheckpoint());
          }

          return yield* stop("held", CHECKPOINT_RESUME_ERROR, {
            preserveCheckpoint: true,
          });
        }

        return yield* stop("held", CHECKPOINT_RESUME_ERROR);
      }

      if (batchContinuation === undefined && completedChunks > 0) {
        const now = yield* Clock.currentTimeMillis;

        if (!isWithinDayGrace(now)) {
          if (resumeDays > 0 && progressStore && cursor !== undefined) {
            yield* saveCheckpointAndPruneObsolete(takeCheckpoint());

            return yield* stop("held", CHECKPOINT_RESUME_ERROR, { preserveCheckpoint: true });
          }

          return yield* stop("held", "The UTC day changed before the next chunk.");
        }

        if (deadlineMs !== undefined && now >= deadlineMs) {
          if (progressStore && cursor !== undefined) {
            yield* saveCheckpointAndPruneObsolete(takeCheckpoint());

            return yield* stop("held", CHECKPOINT_RESUME_ERROR, {
              preserveCheckpoint: true,
            });
          }

          return yield* stop("held", "Pass soft deadline reached before terminal chunk.");
        }

        if ((yield* readPausedSources(now)).has(source))
          return yield* stop("held", "The source was paused during ingestion.");
      }

      const chunkNowMs = yield* Clock.currentTimeMillis;
      // Why this chunk may not use Kernel. It still runs: most URG yards need no
      // browser, and a ledger that cannot be used must not hold them back.
      let kernelUsageError: string | undefined;

      if (batchContinuation === undefined && isMeteredKernel) {
        const ledgerLoad = yield* loadKernelUsageForPass(chunkNowMs);

        if (!ledgerLoad.ok && KernelPendingChunk.runsWithoutKernel(source)) {
          kernelUsageError = ledgerLoad.detail;
        } else if (!ledgerLoad.ok) {
          if (completedChunks > 0 && progressStore && cursor !== undefined) {
            yield* saveCheckpointAndPruneObsolete(takeCheckpoint());
          }

          return yield* holdStorageUnavailable("read", ledgerLoad.detail);
        }
      }

      let chunkRequest: ChunkRequest = {
        source,
        day,
        runId,
        ...(params.urgiisTenantCode !== undefined
          ? { urgiisTenantCode: params.urgiisTenantCode }
          : undefined),
      };

      if (cursor !== undefined) chunkRequest = { ...chunkRequest, cursor };

      if (cursor === undefined && initialPreviousCursor !== undefined)
        chunkRequest = { ...chunkRequest, previousCursor: initialPreviousCursor };

      if (batchContinuation === undefined) {
        const neededStatePath =
          checkpointStatePath ?? (cursor === undefined ? initialTerminalStatePath : undefined);

        if (
          neededStatePath !== undefined &&
          isR2CheckpointStatePath(neededStatePath) &&
          params.checkpointStateStore
        ) {
          if (checkpointState === undefined) {
            const loaded = yield* loadCheckpointStateWithRetry(neededStatePath);

            switch (loaded.status) {
              case "found":
                checkpointState = loaded.packed;
                break;
              case "read_error":
                return yield* holdStorageUnavailable(
                  "read",
                  `Failed to read checkpoint state ${neededStatePath} for ${source} (${day}) from R2: ${loaded.message}`,
                );
              case "corrupt":
                return yield* holdStorageUnavailable(
                  "read",
                  `Corrupt checkpoint state ${neededStatePath} for ${source} (${day}) in R2: ${loaded.reason}`,
                );
              case "missing":
                break;
            }
          }

          chunkRequest = { ...chunkRequest, checkpointStatePath: neededStatePath };
        }
      }

      if (checkpointState !== undefined) chunkRequest = { ...chunkRequest, checkpointState };

      let pendingChunk: KernelUsageEvent | undefined;

      if (
        batchContinuation === undefined &&
        kernelUsageError === undefined &&
        params.kernelUsageStore &&
        KernelPendingChunk.tracks(source)
      ) {
        const row = KernelPendingChunk.begin(source, runId, chunkNowMs);

        const reserved = yield* params.kernelUsageStore
          .reserve(source, kernelUsageMonth(chunkNowMs), row)
          .pipe(Effect.result);

        if (Result.isSuccess(reserved)) pendingChunk = row;
        else {
          const detail = `The Kernel usage ledger could not be saved before the chunk: ${String(reserved.failure).slice(0, 300)}`;

          if (!KernelPendingChunk.runsWithoutKernel(source)) {
            if (completedChunks > 0 && progressStore && cursor !== undefined) {
              yield* saveCheckpointAndPruneObsolete(takeCheckpoint());
            }

            return yield* holdStorageUnavailable("write", detail);
          }

          kernelUsageError = detail;
        }
      }

      if (kernelUsageError !== undefined) {
        yield* Effect.logWarning("Running a chunk without Kernel; its ledger is unavailable", {
          source,
          day,
          runId,
          error: kernelUsageError,
        });
      }

      if (batchContinuation === undefined) {
        const activeContextData =
          cursor === undefined && urgiisSeedContextData !== undefined
            ? urgiisSeedContextData
            : autorecyclerOrgs !== undefined
              ? { kind: "autorecycler" as const, orgs: autorecyclerOrgs }
              : weberbrothersPackedContext !== undefined
                ? weberbrothersPackedContext
                : postgresSourceContext;

        if (activeContextData !== undefined || (isMeteredKernel && params.kernelUsageStore)) {
          chunkRequest = {
            ...chunkRequest,
            sourceContext: {
              ...(activeContextData !== undefined ? { data: activeContextData } : undefined),
              ...(kernelUsageError !== undefined
                ? { kernelUsageError }
                : isMeteredKernel && params.kernelUsageStore
                  ? { kernelUsage: kernelUsageEntries }
                  : undefined),
            },
          };
        }
      }

      if (batchContinuation !== undefined) chunkRequest = { ...chunkRequest, batchContinuation };

      if (batchContinuation === undefined && params.recordingEnabled) {
        recordingChunkSeq += 1;
        chunkRequest = {
          ...chunkRequest,
          recording: { enabled: true, chunkSeq: recordingChunkSeq },
        };
      }

      const chunkResult = yield* runner.runChunk(chunkRequest).pipe(Effect.result);

      if (Result.isFailure(chunkResult)) {
        const { status, message } = chunkResult.failure;

        const reportedUsage = KernelPendingChunk.settlesOnFailure(source)
          ? chunkResult.failure.kernelUsageEvents
          : undefined;

        if (params.kernelUsageStore && isMeteredKernel) {
          const neverRan =
            (status === 503 && message.includes("NoContainerInstanceError")) ||
            (status === 400 && message.includes("Unknown ingestion source."));

          const rows = [...(reportedUsage ?? [])];

          if (pendingChunk !== undefined) {
            rows.push(
              neverRan || reportedUsage !== undefined
                ? KernelPendingChunk.settled(pendingChunk)
                : KernelPendingChunk.lost(pendingChunk, yield* Clock.currentTimeMillis),
            );
          }

          yield* mergeKernelUsage(params.kernelUsageStore, rows);
        }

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
          yield* saveCheckpointAndPruneObsolete(takeCheckpoint());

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

          const deferralCapAlreadyExhausted =
            parseConsecutiveInternalRetries(attempt.previousError) > 0;

          if (
            !deferralCapAlreadyExhausted &&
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

        if (!chunkResult.failure.transient) {
          return yield* stop("rejected", chunkResult.failure.message);
        }

        if (isInternalIngestionError(chunkResult.failure.message)) {
          const canSaveCheckpoint = progressStore !== undefined && cursor !== undefined;

          return yield* recordInternalFailureOrEscalate(chunkResult.failure.message, {
            preserveCheckpoint: canSaveCheckpoint,
            ...(canSaveCheckpoint
              ? { saveCheckpoint: () => saveCheckpointAndPruneObsolete(takeCheckpoint()) }
              : undefined),
          });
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
          yield* saveCheckpointAndPruneObsolete(takeCheckpoint());

          return yield* stop("held", chunkResult.failure.message, {
            preserveCheckpoint: true,
          });
        }

        const forgiven = forgiveExpiredCheckpoint(chunkResult.failure.message);

        if (forgiven !== null) return yield* forgiven;

        return yield* stop(
          chunkResult.failure.transient ? "held" : "rejected",
          chunkResult.failure.message,
        );
      }

      const chunk = chunkResult.success;

      if (chunk.source !== source)
        return yield* stop("rejected", "The chunk belongs to a different ingestion source.");

      if (allowedScopedYards !== null) {
        const outOfScopeYard =
          findOutOfScopeYard(chunk.yards.map((yard) => yard.code)) ??
          findOutOfScopeYard(chunk.keptYards?.map((yard) => yard.code) ?? []) ??
          findOutOfScopeYard(chunk.vehicles.map((vehicle) => vehicle.locationCode)) ??
          findOutOfScopeYard(
            chunk.observedVins
              .map((row) => row.locationCode)
              .filter((code) => code !== UNPLACED_LOCATION),
          );

        if (outOfScopeYard !== undefined)
          return yield* stop(
            "rejected",
            `Scoped ${source} pass returned yard ${outOfScopeYard} outside allowed scope (${[...allowedScopedYards].join(", ")}).`,
          );
      }

      if (chunk.batchContinuation !== undefined && chunk.status === "complete")
        return yield* stop(
          "rejected",
          `Source ${source} returned complete status with pending batch continuation.`,
        );

      // One write, so the pending row is only emptied together with the chunk's own rows.
      yield* recordChunkR2StateUpdates(
        pendingChunk === undefined
          ? chunk
          : {
              ...chunk,
              kernelUsageEvents: [
                ...(chunk.kernelUsageEvents ?? []),
                KernelPendingChunk.settled(pendingChunk),
              ],
            },
        yield* Clock.currentTimeMillis,
      );

      if (chunk.retryAfterMs !== undefined && chunk.retryAfterMs > 0) {
        if (progressStore && chunk.status === "paused" && chunk.cursor !== undefined) {
          if (completedChunks === 0 && chunk.pagesProcessed === 0) {
            consecutiveCooldowns += 1;

            if (consecutiveCooldowns > MAX_CONSECUTIVE_ZERO_PROGRESS_COOLDOWNS) {
              collector.recordChunk(chunk);

              const baseMessage = `Source ${source} stayed in cooldown for ${consecutiveCooldowns} consecutive passes without advancing; clearing stale checkpoint.`;
              const deferral = chunk.deferral;

              const deferralStatus =
                deferral === undefined
                  ? null
                  : deferral.status === "timeout"
                    ? deferral.status
                    : `HTTP ${deferral.status}`;

              const deferralDetail =
                deferral === undefined
                  ? null
                  : deferral.message && deferralStatus && !deferral.message.includes(deferralStatus)
                    ? `${deferralStatus}: ${deferral.message}`
                    : (deferral.message ?? deferralStatus);

              return yield* stop(
                "held",
                chunk.errors.join("; ") ||
                  (deferralDetail !== null && isExternalRefusalError(deferralDetail)
                    ? `${baseMessage} Last deferral (${deferralDetail}).`
                    : baseMessage),
              );
            }
          } else {
            consecutiveCooldowns = 0;
          }

          const absorbed = yield* absorbChunk(chunk).pipe(Effect.result);

          if (Result.isFailure(absorbed)) {
            return yield* holdStorageUnavailable(
              "write",
              `Failed to write streamed census part to R2: ${String(absorbed.failure)}`,
            );
          }

          yield* saveCheckpointAndPruneObsolete(takeCheckpoint());

          const isWorkAllowanceResume =
            chunk.deferral?.kind === "transient" &&
            chunk.retryAfterMs <= CHECKPOINT_RESUME_DELAY_MS;

          const cooldownError = isWorkAllowanceResume
            ? CHECKPOINT_RESUME_ERROR
            : formatCheckpointCooldownError(chunk.retryAfterMs, chunk.deferral?.kind);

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
        const failureError = chunk.errors.join("; ") || `Source ${source} chunk failed.`;

        if (chunk.failureKind === "deterministic") {
          collector.recordChunk(chunk);

          return yield* stop("rejected", failureError);
        }

        const forgiven = forgiveExpiredCheckpoint(failureError);

        if (forgiven !== null) return yield* forgiven;

        if (isInternalIngestionError(failureError)) {
          const canSaveCheckpoint = progressStore !== undefined && cursor !== undefined;

          return yield* recordInternalFailureOrEscalate(failureError, {
            preserveCheckpoint: canSaveCheckpoint,
            ...(canSaveCheckpoint
              ? { saveCheckpoint: () => saveCheckpointAndPruneObsolete(takeCheckpoint()) }
              : undefined),
          });
        }

        collector.recordChunk(chunk);

        return yield* stop("held", failureError);
      }

      const absorbed = yield* absorbChunk(chunk).pipe(Effect.result);

      if (Result.isFailure(absorbed)) {
        return yield* holdStorageUnavailable(
          "write",
          `Failed to write streamed census part to R2: ${String(absorbed.failure)}`,
        );
      }

      if (cursor !== undefined) {
        initialPreviousCursor = undefined;
        urgiisSeedContextData = undefined;
      }

      if (chunk.pagesProcessed > 0) {
        consecutiveCooldowns = 0;
        madeProgressThisAttempt = true;
      }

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
      madeProgressThisAttempt = true;

      if (chunk.status === "complete") {
        if (!chunk.terminal)
          return yield* stop(
            "rejected",
            `Source ${source} returned complete status without terminal proof.`,
          );

        if (params.onYardContacts !== undefined && chunk.contactChecks !== undefined) {
          yield* params.onYardContacts({ source, day, checks: chunk.contactChecks }).pipe(
            Effect.timeout("10 seconds"),
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.interrupt
                : Effect.logWarning("Could not report changed yard contact details", {
                    source,
                    day,
                    runId,
                    cause: Cause.pretty(cause).slice(0, 500),
                  }),
            ),
          );
        }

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
          progressStore !== undefined && resumedFromCheckpoint && !expiredRestartUsed
            ? EXPIRED_LIFETIME_RESTART_ERROR
            : `Crawl exceeded ${Math.round((maxCrawlAgeMs ?? MAX_SINGLE_DAY_RESUME_CRAWL_AGE_MS) / 3_600_000)}-hour age limit before publish; cleared stale checkpoint to restart fresh.`,
        );
      }
    }

    while (activeBatch.length > 0) {
      const flushed = yield* flushActiveBatch().pipe(Effect.result);

      if (Result.isFailure(flushed)) {
        return yield* holdStorageUnavailable(
          "write",
          `Failed to flush final streamed census part to R2: ${String(flushed.failure)}`,
        );
      }
    }

    const connectorPreservedCodes = new Set<string>();
    const keptLimitPreservedCodes = new Set<string>();
    const dropGuardPreservedCodes = new Set<string>();
    const confirmedDropYards: string[] = [];

    if (resumedPublish === null) {
      // Defense-in-depth: strip any yard listed as preserved in cursor/checkpointState
      // or chunk yardIssues so a connector can never accidentally accept a preserved yard.
      for (const code of collector.preservedYardCodes()) connectorPreservedCodes.add(code);

      for (const code of extractPreservedCodes(decodePreservedEnvelope(cursor)))
        connectorPreservedCodes.add(code);

      for (const code of extractPreservedCodes(decodePreservedEnvelope(checkpointState)))
        connectorPreservedCodes.add(code);

      for (const code of connectorPreservedCodes) {
        if (yardsByCode.delete(code)) {
          yield* Effect.logWarning(
            "Stripped connector-preserved yard from accepted yards before publication",
            { source, day, runId, yard: code },
          );
        }
      }

      // Count unique vehicles per yard across both in-memory and streamed R2 parts.
      const vehicleCountByYard = new Map<string, number>();

      for (const locationCode of vinYardIndex.values()) {
        vehicleCountByYard.set(locationCode, (vehicleCountByYard.get(locationCode) ?? 0) + 1);
      }

      const candidateCodes = [...yardsByCode.keys()].sort((a, b) => a.localeCompare(b));

      if (candidateCodes.length > 0) {
        const guardCheckedAt = yield* Clock.currentTimeMillis;
        const candidateKept = serializeKeptYards(new Set(candidateCodes));

        const guardInputs = yield* Effect.all(
          [
            previousSourceYardCounts(source),
            liveSourceYardCounts(source, candidateCodes),
            candidateKept.length > 0
              ? eligibleKeptVinsByYard(
                  source,
                  candidateKept,
                  guardCheckedAt,
                  new Set([
                    ...vinYardIndex.keys(),
                    ...[...observedByKey.values()].map((o) => o.vin),
                  ]),
                )
              : Effect.succeed(new Map<string, Set<string>>()),
          ],
          { concurrency: "unbounded" },
        ).pipe(Effect.result);

        if (Result.isFailure(guardInputs)) {
          const failure = guardInputs.failure;

          if (isSqlError(failure)) {
            if (!failure.reason.isRetryable) {
              return yield* stop(
                "held",
                `Non-retryable SQL error (${failure.reason._tag}): ${String(failure)}`,
              );
            }

            const canSaveCheckpoint = progressStore !== undefined;

            return yield* recordInternalFailureOrEscalate(String(failure), {
              preserveCheckpoint: canSaveCheckpoint,
              ignoreCrawlProgress: true,
              ...(canSaveCheckpoint
                ? {
                    saveCheckpoint: () =>
                      saveCheckpointAndPruneObsolete(takeCheckpoint({ crawlCompleted: true })),
                  }
                : undefined),
            });
          }

          return yield* stop("rejected", String(failure));
        }

        const [priorYardRows, liveYardCounts, eligibleKept] = guardInputs.success;
        const priorYardByCode = new Map(priorYardRows.map((row) => [row.code, row]));

        const existingFlags = params.yardDropGuardStore
          ? yield* params.yardDropGuardStore.load(source)
          : {};

        const nextFlags = pruneExpiredDropFlags(existingFlags, day);

        let flagsDirty =
          nextFlags.size !== Object.keys(existingFlags).length ||
          [...nextFlags.entries()].some(
            ([code, pruned]) =>
              pruned.flaggedDays.length !== (existingFlags[code]?.flaggedDays.length ?? 0),
          );

        const alertsToEmit: YardDropPreservedAlert[] = [];

        for (const code of candidateCodes) {
          const observedCount = vehicleCountByYard.get(code) ?? 0;
          const keptCount = eligibleKept.get(code)?.size ?? 0;
          const effectiveCount = observedCount + keptCount;

          if (keptCount > 0 && keptCount * 100 > effectiveCount * KEPT_VEHICLE_LIMIT_PERCENT) {
            keptLimitPreservedCodes.add(code);
            yardsByCode.delete(code);
            const pct = Math.round((keptCount / effectiveCount) * 1000) / 10;

            const reason = `Yard ${code} has ${keptCount}/${effectiveCount} kept vehicles (${pct}%, limit ${KEPT_VEHICLE_LIMIT_PERCENT}%). Existing inventory stays preserved.`;

            collector.recordYardIssue({ code, disposition: "preserved", reason });
            collector.recordWarning(reason);
            continue;
          }

          const priorYard = priorYardByCode.get(code);

          const priorAcceptedCount = Math.max(
            priorYard?.accepted ?? 0,
            liveYardCounts.get(code) ?? 0,
          );

          const threshold = yardDropGuardThreshold(guardCheckedAt, priorYard?.publishedAt);

          if (
            !isYardDropTriggered(priorAcceptedCount, effectiveCount, threshold.daysSinceLastPublish)
          )
            continue;

          const confirmationDaysRequired =
            priorAcceptedCount >= YARD_DROP_GUARD_MIN_PRIOR
              ? YARD_DROP_GUARD_LARGE_CONFIRM_DAYS
              : YARD_DROP_GUARD_SMALL_CONFIRM_DAYS;

          const existingFlag = nextFlags.get(code);

          const priorDistinctDays = existingFlag
            ? existingFlag.flaggedDays.filter((flaggedDay) => utcDayDiff(day, flaggedDay) >= 1)
            : [];

          const alreadyFlaggedToday =
            existingFlag !== undefined && existingFlag.flaggedDays.includes(day);

          if (priorDistinctDays.length + 1 >= confirmationDaysRequired) {
            confirmedDropYards.push(code);
            yield* Effect.logWarning(
              "Accepting per-yard inventory drop confirmed across separate clean UTC days",
              {
                source,
                day,
                runId,
                yard: code,
                priorAccepted: priorAcceptedCount,
                observedCount,
                priorFlaggedDays: priorDistinctDays,
                confirmationDaysRequired,
              },
            );
            continue;
          }

          dropGuardPreservedCodes.add(code);
          yardsByCode.delete(code);

          const mergedDays = [...new Set([...priorDistinctDays, day])].sort((a, b) =>
            a.localeCompare(b),
          );

          const [firstMergedDay, ...restMergedDays] = mergedDays;

          const updatedDays: readonly [typeof IngestionDay.Type, ...(typeof IngestionDay.Type)[]] =
            firstMergedDay !== undefined ? [firstMergedDay, ...restMergedDays] : [day];

          const heldDays = updatedDays.length;
          const holdDaysBeforeConfirm = confirmationDaysRequired - 1;
          const remainingDaysToConfirm = confirmationDaysRequired - heldDays;
          const remainingLabel = remainingDaysToConfirm === 1 ? "day" : "days";

          const dropPercent =
            Math.round(((priorAcceptedCount - effectiveCount) / priorAcceptedCount) * 1000) / 10;

          const thresholdDetail =
            threshold.daysSinceLastPublish === null
              ? `threshold >${threshold.maxDropPercent}% with prior >=${YARD_DROP_GUARD_MIN_PRIOR}`
              : `threshold >${threshold.maxDropPercent}% after ${threshold.daysSinceLastPublish} ${threshold.daysSinceLastPublish === 1 ? "day" : "days"} since last publish with prior >=${YARD_DROP_GUARD_MIN_PRIOR}`;

          const reason =
            effectiveCount === 0
              ? `Yard ${code} dropped from ${priorAcceptedCount} to 0 vehicles (100% drop; held day ${heldDays} of ${holdDaysBeforeConfirm} before confirmation). Existing inventory stays preserved; will confirm and accept if 0 vehicles repeat on ${remainingDaysToConfirm} more separate clean UTC ${remainingLabel}, or clears automatically on recovery.`
              : `Yard ${code} dropped from ${priorAcceptedCount} to ${effectiveCount} vehicles (${dropPercent}% drop, ${thresholdDetail}; held day ${heldDays} of ${holdDaysBeforeConfirm} before confirmation). Existing inventory stays preserved; will confirm and accept if the drop repeats on ${remainingDaysToConfirm} more separate clean UTC ${remainingLabel}, or clears automatically on recovery.`;

          collector.recordYardIssue({
            code,
            disposition: "preserved",
            reason,
          });
          collector.recordWarning(reason);

          yield* Effect.logWarning("Preserving yard after per-yard drop guard triggered", {
            source,
            day,
            runId,
            yard: code,
            priorAccepted: priorAcceptedCount,
            observedCount,
            dropPercent,
            daysSinceLastPublish: threshold.daysSinceLastPublish,
            maxDropPercent: threshold.maxDropPercent,
            heldDays,
            confirmationDaysRequired,
            remainingDaysToConfirm,
            sameDayRetry: alreadyFlaggedToday,
          });

          if (!alreadyFlaggedToday) {
            nextFlags.set(code, {
              flaggedDays: updatedDays,
              priorAccepted: priorAcceptedCount,
              observedCount,
              flaggedAt: guardCheckedAt,
            });
            flagsDirty = true;
            alertsToEmit.push({
              source,
              yard: code,
              day,
              priorAccepted: priorAcceptedCount,
              observedCount,
              dropPercent,
              heldDays,
              confirmationDaysRequired,
              remainingDaysToConfirm,
              reason,
            });
          } else if (
            existingFlag.priorAccepted !== priorAcceptedCount ||
            existingFlag.observedCount !== observedCount
          ) {
            nextFlags.set(code, {
              ...existingFlag,
              priorAccepted: priorAcceptedCount,
              observedCount,
            });
            flagsDirty = true;
          }
        }

        if (flagsDirty && params.yardDropGuardStore !== undefined) {
          yield* params.yardDropGuardStore.save(
            source,
            Object.fromEntries(nextFlags),
            guardCheckedAt,
          );
        }

        if (params.onYardDropPreserved !== undefined) {
          for (const alert of alertsToEmit) {
            yield* params.onYardDropPreserved(alert).pipe(
              Effect.tapCause((cause) =>
                Effect.logWarning("Failed to deliver yard drop preserved alert", {
                  source,
                  day,
                  runId,
                  yard: alert.yard,
                  cause: Cause.pretty(cause).slice(0, 500),
                }),
              ),
              Effect.ignore,
            );
          }
        }
      }

      const excludedCodes = new Set<string>([
        ...connectorPreservedCodes,
        ...keptLimitPreservedCodes,
        ...dropGuardPreservedCodes,
      ]);

      if (excludedCodes.size > 0) {
        let excludedVehicleCount = 0;

        for (const [vin, locationCode] of vinYardIndex) {
          if (excludedCodes.has(locationCode)) {
            excludedVehicleCount += 1;
            vinYardIndex.delete(vin);
          }
        }

        if (excludedVehicleCount > 0) {
          if (partStore) {
            const oldParts = streamedParts.splice(0, streamedParts.length);
            const filteredBatch: CensusVehicle[] = [];

            const flushFilteredBatch = Effect.fnUntraced(function* () {
              if (filteredBatch.length === 0) return;

              const slice = filteredBatch.splice(0, MAX_VEHICLES_PER_PART);
              const ordinal = streamedParts.length;
              const part = buildVehicleCensusPart(ordinal, slice);
              const sha256 = censusPartDigest(part);
              const key = progressStreamedPartKey({ day, source, runId, ordinal, sha256 });
              const written = yield* writePartWithRetry(key, slice);

              if (Result.isFailure(written)) return yield* Effect.fail(written.failure);

              streamedParts.push({
                key,
                ordinal,
                vehicleCount: slice.length,
                sha256,
              });
            });

            for (const partRef of oldParts) {
              obsoletePartKeys.add(partRef.key);
              const partRead = yield* readPartWithRetry(partRef.key);

              if (partRead.status !== "found") {
                return yield* holdStorageUnavailable(
                  "read",
                  `Failed to read streamed part ${partRef.ordinal} (${partRef.key}) from R2 while filtering preserved yards for ${source}: ${partRead.status}`,
                );
              }

              for (const vehicle of partRead.vehicles) {
                if (excludedCodes.has(vehicle.locationCode)) continue;

                filteredBatch.push(vehicle);

                if (filteredBatch.length >= MAX_VEHICLES_PER_PART) {
                  const flushed = yield* flushFilteredBatch().pipe(Effect.result);

                  if (Result.isFailure(flushed)) {
                    return yield* holdStorageUnavailable(
                      "write",
                      `Failed to write filtered streamed census part to R2: ${String(flushed.failure)}`,
                    );
                  }
                }
              }
            }

            while (filteredBatch.length > 0) {
              const flushed = yield* flushFilteredBatch().pipe(Effect.result);

              if (Result.isFailure(flushed)) {
                return yield* holdStorageUnavailable(
                  "write",
                  `Failed to write final filtered streamed census part to R2: ${String(flushed.failure)}`,
                );
              }
            }

            // A part whose vehicles were unaffected hashes to the exact same key;
            // never prune keys that remain referenced by the rebuilt streamedParts.
            for (const part of streamedParts) obsoletePartKeys.delete(part.key);
          } else {
            const keptVehicles: CensusVehicle[] = [];

            for (const batch of inMemoryParts) {
              for (const vehicle of batch) {
                if (!excludedCodes.has(vehicle.locationCode)) keptVehicles.push(vehicle);
              }
            }

            inMemoryParts.length = 0;

            for (let offset = 0; offset < keptVehicles.length; offset += MAX_VEHICLES_PER_PART) {
              inMemoryParts.push(keptVehicles.slice(offset, offset + MAX_VEHICLES_PER_PART));
            }
          }

          const remainingVehicles = partStore
            ? streamedParts.reduce((sum, part) => sum + part.vehicleCount, 0)
            : inMemoryParts.reduce((sum, part) => sum + part.length, 0);

          processed = Math.max(remainingVehicles + rejected, processed - excludedVehicleCount);
          raw = Math.max(processed, raw - excludedVehicleCount);
        }
      }
    }

    const allPreservedCodes = new Set<string>([
      ...connectorPreservedCodes,
      ...keptLimitPreservedCodes,
      ...dropGuardPreservedCodes,
    ]);

    const yards = [...yardsByCode.values()].sort((a, b) => a.code.localeCompare(b.code));
    yardsByCode.clear();
    const acceptedCodes = new Set(yards.map((y) => y.code));

    if (allowedScopedYards !== null) {
      const outOfScopeYard =
        findOutOfScopeYard(acceptedCodes) ??
        findOutOfScopeYard(vinYardIndex.values()) ??
        findOutOfScopeYard(keptByYard.keys());

      if (outOfScopeYard !== undefined)
        return yield* stop(
          "rejected",
          `Scoped ${source} pass attempted to publish yard ${outOfScopeYard} outside allowed scope (${[...allowedScopedYards].join(", ")}).`,
        );
    }

    const [firstYard] = yards;

    if (!firstYard) {
      if (dropGuardPreservedCodes.size > 0 || keptLimitPreservedCodes.size > 0) {
        const preservedList = [...new Set([...dropGuardPreservedCodes, ...keptLimitPreservedCodes])]
          .sort((a, b) => a.localeCompare(b))
          .join(", ");

        const cause =
          dropGuardPreservedCodes.size > 0
            ? "by the per-yard drop guard"
            : `by the ${KEPT_VEHICLE_LIMIT_PERCENT}% kept vehicle limit`;

        return yield* stop(
          "rejected",
          `All yards in ${source} were preserved ${cause} (${preservedList}); prior inventory is preserved.`,
        );
      }

      return yield* stop("rejected", `Source ${source} completed with zero accepted yards.`);
    }

    const observations = [...observedByKey.values()];
    observedByKey.clear();

    const totalVehicles = partStore
      ? streamedParts.reduce((sum, part) => sum + part.vehicleCount, 0)
      : inMemoryParts.reduce((sum, part) => sum + part.length, 0);

    const loadAllVehiclesForHandoff = Effect.fnUntraced(function* () {
      const all: CensusVehicle[] = [];

      if (partStore) {
        for (const partRef of streamedParts) {
          const partRead = yield* readPartWithRetry(partRef.key);

          if (partRead.status !== "found") {
            yield* Effect.logWarning(
              "Skipping handoff snapshot because a streamed R2 part could not be read after publish",
              {
                source,
                day,
                runId,
                key: partRef.key,
                status: partRead.status,
              },
            );

            return null;
          }

          for (const vehicle of partRead.vehicles) all.push(vehicle);
        }
      } else {
        for (const batch of inMemoryParts) {
          for (const vehicle of batch) all.push(vehicle);
        }
      }

      return all.sort((a, b) => a.vin.localeCompare(b.vin));
    });

    // If a previously held inline publish already committed in Postgres (lost reply),
    // fetch its idempotent receipt and complete post-publish steps without re-staging.
    if (resumedPublish !== null && publishedRunId === resumedPublish.runId) {
      const committedIdentity = resumedPublish;

      const buildCommittedHoldCheckpoint = (): ProgressCheckpoint => {
        const holdCheckpoint: ProgressCheckpoint = partStore
          ? {
              version: 2,
              source,
              day,
              crawlStartedAt,
              cursor: cursor ?? null,
              ...(checkpointStatePath !== undefined ? { checkpointStatePath } : undefined),
              ...(initialTerminalStatePath !== undefined
                ? { previousTerminalStatePath: initialTerminalStatePath }
                : undefined),
              pendingPublish: committedIdentity,
              pagesProcessed,
              raw,
              processed,
              rejected,
              reportedDuplicates,
              yards,
              vehicles: [],
              observed: observations,
              streamedParts: [...streamedParts],
              vinYards: [],
              consecutiveCooldowns: publishFailures,
            }
          : {
              version: 1,
              source,
              day,
              crawlStartedAt,
              cursor: cursor ?? null,
              ...(checkpointStatePath !== undefined ? { checkpointStatePath } : undefined),
              ...(initialTerminalStatePath !== undefined
                ? { previousTerminalStatePath: initialTerminalStatePath }
                : undefined),
              pendingPublish: committedIdentity,
              pagesProcessed,
              raw,
              processed,
              rejected,
              reportedDuplicates,
              yards,
              vehicles: inMemoryParts.flat(),
              observed: observations,
              consecutiveCooldowns: publishFailures,
            };

        const checkpointDiagnostics = collector.toCheckpoint();

        return checkpointDiagnostics !== undefined
          ? { ...holdCheckpoint, diagnostics: checkpointDiagnostics }
          : holdCheckpoint;
      };

      const settled = yield* Effect.gen(function* () {
        const receiptStep = yield* runPublish(
          Effect.gen(function* () {
            const publishNowMs = yield* Clock.currentTimeMillis;
            const lockTimeoutMs = resolvePublishLockTimeoutMs(publishNowMs);

            if (lockTimeoutMs === null && progressStore !== undefined) {
              return { kind: "deferred_deadline" as const };
            }

            const receipt = yield* saveCensus(committedIdentity, saveOptions(lockTimeoutMs));

            return { kind: "receipt" as const, receipt };
          }),
        );

        if (receiptStep.kind === "deferred_deadline") {
          return { deferred: true as const };
        }

        const completedAt = yield* Clock.currentTimeMillis;

        yield* recordAttemptPublished({
          source,
          day,
          runId,
          completedAt,
          ...(requirePublishedDay ? { requirePublished: true } : undefined),
        });

        return { deferred: false as const, receipt: receiptStep.receipt, completedAt };
      }).pipe(Effect.result);

      if (Result.isFailure(settled)) {
        if (!isSqlError(settled.failure)) return yield* stop("rejected", String(settled.failure));

        if (isLockTimeoutError(settled.failure) && progressStore !== undefined) {
          yield* Effect.logWarning(
            "Committed receipt lookup timed out waiting for Postgres lock; keeping deferred checkpoint for next tick",
            {
              source,
              day,
              runId,
              pendingRunId: committedIdentity.runId,
              error: String(settled.failure),
            },
          );
          yield* saveCheckpointAndPruneObsolete(buildCommittedHoldCheckpoint());

          return yield* stop("held", CHECKPOINT_RESUME_ERROR, { preserveCheckpoint: true });
        }

        return yield* holdPublish(settled.failure, buildCommittedHoldCheckpoint());
      }

      if (settled.success.deferred) {
        yield* saveCheckpointAndPruneObsolete(buildCommittedHoldCheckpoint());

        return yield* stop("held", CHECKPOINT_RESUME_ERROR, { preserveCheckpoint: true });
      }

      const { receipt, completedAt } = settled.success;

      if (params.yardDropGuardStore !== undefined && acceptedCodes.size > 0) {
        const currentFlags = yield* params.yardDropGuardStore.load(source);
        const nextFlags = pruneExpiredDropFlags(currentFlags, day);
        let changed = nextFlags.size !== Object.keys(currentFlags).length;

        for (const code of acceptedCodes) {
          if (nextFlags.delete(code)) changed = true;
        }

        if (changed)
          yield* params.yardDropGuardStore.save(source, Object.fromEntries(nextFlags), completedAt);
      }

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

      const saveHandoffAfterCursor = params.onPublished
        ? Effect.gen(function* () {
            const handoffVehicles = yield* loadAllVehiclesForHandoff();

            if (handoffVehicles !== null && params.onPublished) {
              const observedVins = [
                ...new Set([
                  ...handoffVehicles.map((v) => v.vin),
                  ...observations.flatMap((o) =>
                    acceptedCodes.has(o.locationCode) ? [o.vin] : [],
                  ),
                ]),
              ].sort();

              yield* params.onPublished({
                version: 1,
                source,
                day,
                runId: committedIdentity.runId,
                publishedAt: completedAt,
                terminalCursor: cursor,
                pagesProcessed,
                vehiclesProcessed: Math.max(processed, handoffVehicles.length + rejected),
                uniqueVehicles: handoffVehicles.length,
                duplicateVehicles: reportedDuplicates,
                rejectedVehicles: rejected,
                errors: [],
                vehicles: handoffVehicles,
                yards,
                observedVins,
              });
            }
          })
        : undefined;

      yield* finalizePublishedCheckpointState({
        terminalRunId: committedIdentity.runId,
        completedAt,
        terminalCursor: cursor,
        activeStatePath: checkpointStatePath,
        priorTerminalStatePath: initialTerminalStatePath,
        extraPartKeys: collectTrackedPartKeys(),
        afterTerminalCursorSaved: saveHandoffAfterCursor,
      });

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

    const hasUnplacedObservations = observations.some((o) => o.locationCode === UNPLACED_LOCATION);

    // Publishing matches presence by VIN across the source, so any accepted yard can carry an
    // unplaced VIN. A preserved yard may own it, which would refuse the whole census.
    const known = hasUnplacedObservations
      ? yield* listKnownSourceYards(source).pipe(Effect.result)
      : null;

    const placeable =
      known !== null &&
      Result.isSuccess(known) &&
      known.success.every((code) => acceptedCodes.has(code));

    // Filter extra observations to accepted yards so stageSourceCensusPart accepts them cleanly.
    const extraObserved = observations.flatMap((o) => {
      if (acceptedCodes.has(o.locationCode)) return [o];

      return placeable && o.locationCode === UNPLACED_LOCATION && !vinYardIndex.has(o.vin)
        ? [{ vin: o.vin, locationCode: firstYard.code }]
        : [];
    });

    const vehiclePartCount = partStore ? streamedParts.length : inMemoryParts.length;

    const vehiclePartDigests = partStore
      ? streamedParts.map((part) => part.sha256)
      : inMemoryParts.map((batch, ordinal) =>
          censusPartDigest(buildVehicleCensusPart(ordinal, batch)),
        );

    const metadataPart = buildMetadataCensusPart({
      ordinal: vehiclePartCount,
      yards,
      extraObserved,
      vehicleCount: totalVehicles,
      raw: Math.max(raw, processed, totalVehicles),
      processed: Math.max(processed, totalVehicles + rejected),
      rejected,
      reportedDuplicates,
    });

    const metadataDigest = censusPartDigest(metadataPart);
    const partDigests = [...vehiclePartDigests, metadataDigest];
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

    const buildFinishedCheckpoint = (
      checkpointIdentity: CensusIdentity,
      observed: ProgressCheckpoint["observed"],
      options: { readonly staged?: boolean; readonly keepVinYards?: boolean },
    ): ProgressCheckpoint => {
      const diagnostics = collector.toCheckpoint();
      const keptYards = serializeKeptYards(acceptedCodes);

      if (partStore) {
        const base: ProgressCheckpointV2 = {
          version: 2,
          source,
          day,
          crawlStartedAt,
          cursor: cursor ?? null,
          ...(checkpointStatePath !== undefined ? { checkpointStatePath } : undefined),
          ...(initialTerminalStatePath !== undefined
            ? { previousTerminalStatePath: initialTerminalStatePath }
            : undefined),
          pendingPublish: checkpointIdentity,
          pagesProcessed,
          raw,
          processed,
          rejected,
          reportedDuplicates,
          yards,
          ...(keptYards.length > 0 ? { keptYards } : undefined),
          vehicles: [],
          observed,
          streamedParts: [...streamedParts],
          vinYards: options.keepVinYards ? buildVinYards(vinYardIndex) : [],
          consecutiveCooldowns: publishFailures,
        };

        const withStaged = options.staged ? { ...base, staged: true } : base;

        return diagnostics !== undefined ? { ...withStaged, diagnostics } : withStaged;
      }

      const finished: ProgressCheckpointV1 = {
        version: 1,
        source,
        day,
        crawlStartedAt,
        cursor: cursor ?? null,
        ...(checkpointStatePath !== undefined ? { checkpointStatePath } : undefined),
        ...(initialTerminalStatePath !== undefined
          ? { previousTerminalStatePath: initialTerminalStatePath }
          : undefined),
        pendingPublish: checkpointIdentity,
        pagesProcessed,
        raw,
        processed,
        rejected,
        reportedDuplicates,
        yards,
        ...(keptYards.length > 0 ? { keptYards } : undefined),
        vehicles: inMemoryParts.flat(),
        observed,
        consecutiveCooldowns: publishFailures,
      };

      return diagnostics !== undefined ? { ...finished, diagnostics } : finished;
    };

    const holdFinishedCrawl = (
      failure: SqlError,
      observed: ProgressCheckpoint["observed"],
      keepVinYards = false,
    ) => holdPublish(failure, buildFinishedCheckpoint(identity, observed, { keepVinYards }));

    // Sealing now would drop the unplaced VINs and mark their cars missing, so the
    // next pass places them.
    if (known !== null && Result.isFailure(known) && isSqlError(known.failure))
      return yield* holdFinishedCrawl(known.failure, observations, true);

    // Unplaced VINs are settled; release the VIN -> yard index before staging.
    vinYardIndex.clear();
    yardCodeIntern.clear();

    const openCensus = Effect.fnUntraced(function* (
      reopenedConfirmedDropYards?: readonly string[],
      reopenedKeptYards?: CensusPlan["keptYards"],
      reopenedEngineValidated?: boolean,
    ) {
      const knownYards = yield* listKnownSourceYards(source);

      const allCodes = [...new Set([...acceptedCodes, ...knownYards, ...allPreservedCodes])].sort(
        (a, b) => a.localeCompare(b),
      );

      const yardDispositions = allCodes.map((code) => ({
        code,
        disposition: acceptedCodes.has(code) ? ("accepted" as const) : ("preserved" as const),
      }));

      const [firstYardDisp, ...restYards] = yardDispositions;

      if (!firstYardDisp) throw new Error("Expected at least one yard disposition.");

      const planYards: CensusPlan["yards"] = [firstYardDisp, ...restYards];
      collector.recordPlanYards(planYards);
      const priorAccepted = yield* scopedSourcePrior(source, planYards);
      const totalProcessed = Math.max(processed, totalVehicles + rejected);
      const totalRaw = Math.max(raw, totalProcessed);

      const baseExpected: CensusPlan["expected"] = {
        raw: totalRaw,
        processed: totalProcessed,
        rejected,
        unique: totalVehicles,
      };

      const expected: CensusPlan["expected"] =
        reportedDuplicates > 0 ? { ...baseExpected, reportedDuplicates } : baseExpected;

      const confirmedList = [
        ...new Set(
          (reopenedConfirmedDropYards ?? confirmedDropYards).filter((code) =>
            acceptedCodes.has(code),
          ),
        ),
      ].sort((a, b) => a.localeCompare(b));

      const activePlanKept =
        reopenedKeptYards !== undefined
          ? reopenedKeptYards.filter((y) => acceptedCodes.has(y.code))
          : serializeKeptYards(acceptedCodes);

      const isEngineValidated =
        reopenedEngineValidated !== undefined
          ? reopenedEngineValidated
          : isUnifiedEngineHostCursor(cursor);

      const plan: CensusPlan = {
        ...identity,
        startedAt: planStartedAt,
        priorAccepted,
        parts: [firstDigest, ...restDigests],
        yards: planYards,
        expected,
        ...(confirmedList.length > 0 ? { confirmedDropYards: confirmedList } : undefined),
        ...(activePlanKept.length > 0 ? { keptYards: activePlanKept } : undefined),
        ...(isEngineValidated ? { engineValidated: true as const } : undefined),
      };

      yield* openSourceCensus(plan);
    });

    // Persist the sealed manifest before staging so an abrupt crash mid-staging
    // resumes idempotently without re-crawling any chunks.
    if (partStore && progressStore && streamedParts.length > 0 && !resumedPublish) {
      yield* saveCheckpointAndPruneObsolete(
        buildFinishedCheckpoint(identity, extraObserved, { staged: false }),
      );
    }

    const publishEffect = Effect.gen(function* () {
      // A retried publish keeps the plan its first pass opened: a census run has one plan.
      let opened =
        resumedPublish || params.autonomousClaim?.isRetry
          ? yield* readSourceCensusPlan(identity)
          : null;

      let reopenedConfirmed: readonly string[] | undefined = undefined;
      let reopenedKept: CensusPlan["keptYards"] = undefined;
      let reopenedEngineValidated: boolean | undefined = undefined;

      // Another source can take a car from this one between passes. The opened plan
      // counted it and cannot change, so an unpublished one gives way to a new plan
      // (or refreshes only priorAccepted in place on a same-run autonomous retry).
      if (opened && publishedRunId !== identity.runId) {
        if (
          identity.runId !== runId &&
          (yield* scopedSourcePrior(source, opened.yards)) !== opened.priorAccepted
        ) {
          reopenedConfirmed = opened.confirmedDropYards;
          reopenedKept = opened.keptYards;
          reopenedEngineValidated = opened.engineValidated === true;
          identity = identityFor(runId);
          opened = null;

          if (partStore && progressStore && streamedParts.length > 0) {
            yield* saveCheckpointAndPruneObsolete(
              buildFinishedCheckpoint(identity, extraObserved, { staged: false }),
            );
          }
        } else if (identity.runId === runId && params.autonomousClaim?.isRetry) {
          opened = yield* refreshOpenSourceCensusPriorAccepted(identity);
        }
      }

      if (opened) collector.recordPlanYards(opened.yards);
      else yield* openCensus(reopenedConfirmed, reopenedKept, reopenedEngineValidated);

      const stagedOrdinals =
        opened !== null ? yield* listStagedPartOrdinals(identity) : new Set<number>();

      if (partStore) {
        for (const partRef of streamedParts) {
          if (stagedOrdinals.has(partRef.ordinal)) continue;

          const partRead = yield* readPartWithRetry(partRef.key);

          switch (partRead.status) {
            case "read_error":
              return yield* Effect.fail(
                new StreamedPartStorageError(
                  `Failed to read streamed part ${partRef.ordinal} (${partRef.key}) for ${source} from R2: ${partRead.message}`,
                ),
              );
            case "missing":
              return yield* Effect.fail(
                new StreamedPartIntegrityError(
                  `The saved streamed part ${partRef.ordinal} (${partRef.key}) for ${source} is missing, so it was not published. The next attempt crawls the source again.`,
                ),
              );
            case "corrupt":
              return yield* Effect.fail(
                new StreamedPartIntegrityError(
                  `The saved streamed part ${partRef.ordinal} (${partRef.key}) for ${source} is corrupt (${partRead.reason}), so it was not published. The next attempt crawls the source again.`,
                ),
              );
            case "found": {
              const partVehicles = partRead.vehicles;

              if (partVehicles.length !== partRef.vehicleCount) {
                return yield* Effect.fail(
                  new StreamedPartIntegrityError(
                    `The saved streamed part ${partRef.ordinal} (${partRef.key}) for ${source} is incomplete (expected ${partRef.vehicleCount} vehicles, got ${partVehicles.length}), so it was not published. The next attempt crawls the source again.`,
                  ),
                );
              }

              const part = buildVehicleCensusPart(partRef.ordinal, partVehicles);

              if (censusPartDigest(part) !== partRef.sha256) {
                return yield* Effect.fail(
                  new StreamedPartIntegrityError(
                    `The saved streamed part ${partRef.ordinal} (${partRef.key}) for ${source} failed digest verification, so it was not published. The next attempt crawls the source again.`,
                  ),
                );
              }

              yield* stageSourceCensusPart(identity, part);
              break;
            }
          }
        }
      } else {
        for (let ordinal = 0; ordinal < inMemoryParts.length; ordinal += 1) {
          if (stagedOrdinals.has(ordinal)) continue;

          const batch = inMemoryParts[ordinal];

          if (!batch) continue;

          yield* stageSourceCensusPart(identity, buildVehicleCensusPart(ordinal, batch));
        }
      }

      if (!stagedOrdinals.has(metadataPart.ordinal)) {
        yield* stageSourceCensusPart(identity, metadataPart);
      }

      const saveDeferredPublishCheckpoint = Effect.fnUntraced(function* () {
        if (partStore) {
          // Keep streamedParts and summary metadata in the deferred v2 manifest so
          // all R2 parts stay referenced until publishSourceCensus commits, and can
          // re-stage under a new CensusPlan if priorAccepted changes before commit.
          yield* saveCheckpointAndPruneObsolete(
            buildFinishedCheckpoint(identity, extraObserved, { staged: true }),
          );
        } else {
          const checkpointDiagnostics = collector.toCheckpoint();

          const deferredBase: ProgressCheckpointV1 = {
            version: 1,
            source,
            day,
            crawlStartedAt,
            // The next crawl continues from here once this census is published.
            cursor: cursor ?? null,
            ...(checkpointStatePath !== undefined ? { checkpointStatePath } : undefined),
            ...(initialTerminalStatePath !== undefined
              ? { previousTerminalStatePath: initialTerminalStatePath }
              : undefined),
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

          yield* saveCheckpointAndPruneObsolete(deferredCheckpoint);
        }
      });

      const beforePublishMs = yield* Clock.currentTimeMillis;

      // Large censuses (>= 20k vehicles) always hand off publishSourceCensus to a
      // fresh Worker invocation via pendingPublish so staging and publishing never
      // compete for the same 128 MiB isolate heap or CPU slice. Also defer cleanly
      // when remaining time before hardDeadlineMs is below the publish cleanup buffer.
      const shouldDeferPublish =
        progressStore !== undefined &&
        ((deferLargePublish && totalVehicles >= 20_000) ||
          (deadlineMs !== undefined && beforePublishMs >= deadlineMs) ||
          resolvePublishLockTimeoutMs(beforePublishMs) === null);

      if (shouldDeferPublish) {
        yield* saveDeferredPublishCheckpoint();

        return { deferred: true as const };
      }

      const publishStep = yield* runPublish(
        Effect.gen(function* () {
          const publishNowMs = yield* Clock.currentTimeMillis;
          const lockTimeoutMs = resolvePublishLockTimeoutMs(publishNowMs);

          if (lockTimeoutMs === null && progressStore !== undefined) {
            return { kind: "deferred_deadline" as const };
          }

          const scopeLaterDay = params.autonomousClaim?.kind === "tenant";

          const receipt = yield* saveCensus(identity, {
            ...saveOptions(lockTimeoutMs),
            ...(scopeLaterDay ? { scopeLaterDayToAcceptedYards: true } : undefined),
          });

          const completedAt = yield* Clock.currentTimeMillis;

          return { kind: "published" as const, receipt, completedAt };
        }),
      ).pipe(Effect.result);

      if (Result.isFailure(publishStep)) {
        if (
          isSqlError(publishStep.failure) &&
          isLockTimeoutError(publishStep.failure) &&
          progressStore !== undefined
        ) {
          yield* Effect.logWarning(
            "Inline publish timed out waiting for Postgres lock; saving clean deferred publish checkpoint",
            {
              source,
              day,
              runId,
              error: String(publishStep.failure),
            },
          );
          yield* saveDeferredPublishCheckpoint();

          return { deferred: true as const };
        }

        return yield* Effect.fail(publishStep.failure);
      }

      if (publishStep.success.kind === "deferred_deadline") {
        yield* Effect.logWarning(
          "Deferring inline publish after lock wait because remaining time before hard deadline is below buffer",
          {
            source,
            day,
            runId,
            hardDeadlineMs,
          },
        );
        yield* saveDeferredPublishCheckpoint();

        return { deferred: true as const };
      }

      const { receipt, completedAt } = publishStep.success;

      yield* recordAttemptPublished({
        source,
        day,
        runId,
        completedAt,
        ...(requirePublishedDay ? { requirePublished: true } : undefined),
      });

      return { deferred: false as const, receipt, completedAt };
    });

    const published = yield* publishEffect.pipe(Effect.result);

    if (Result.isFailure(published)) {
      if (published.failure instanceof StreamedPartStorageError) {
        return yield* holdStorageUnavailable("read", published.failure.message);
      }

      if (published.failure instanceof StreamedPartIntegrityError) {
        return yield* stop("held", published.failure.message);
      }

      if (!isSqlError(published.failure)) return yield* stop("rejected", String(published.failure));

      return yield* holdFinishedCrawl(published.failure, extraObserved);
    }

    if (published.success.deferred)
      return yield* stop("held", CHECKPOINT_RESUME_ERROR, { preserveCheckpoint: true });

    const { receipt, completedAt } = published.success;

    if (params.yardDropGuardStore !== undefined && acceptedCodes.size > 0) {
      const currentFlags = yield* params.yardDropGuardStore.load(source);
      const nextFlags = pruneExpiredDropFlags(currentFlags, day);
      let changed = nextFlags.size !== Object.keys(currentFlags).length;

      for (const code of acceptedCodes) {
        if (nextFlags.delete(code)) changed = true;
      }

      if (changed)
        yield* params.yardDropGuardStore.save(source, Object.fromEntries(nextFlags), completedAt);
    }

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

    const saveHandoffAfterCursor = params.onPublished
      ? Effect.gen(function* () {
          const handoffVehicles = yield* loadAllVehiclesForHandoff();

          if (handoffVehicles !== null && params.onPublished) {
            const observedVins = [
              ...new Set([
                ...handoffVehicles.map((v) => v.vin),
                ...extraObserved.map((o) => o.vin),
              ]),
            ].sort();

            yield* params.onPublished({
              version: 1,
              source,
              day,
              runId: identity.runId,
              publishedAt: completedAt,
              terminalCursor: cursor,
              pagesProcessed,
              vehiclesProcessed: Math.max(processed, handoffVehicles.length + rejected),
              uniqueVehicles: handoffVehicles.length,
              duplicateVehicles: reportedDuplicates,
              rejectedVehicles: rejected,
              errors: [],
              vehicles: handoffVehicles,
              yards,
              observedVins,
            });
          }
        })
      : undefined;

    yield* finalizePublishedCheckpointState({
      terminalRunId: identity.runId,
      completedAt,
      terminalCursor: cursor,
      activeStatePath: checkpointStatePath,
      priorTerminalStatePath: initialTerminalStatePath,
      extraPartKeys: collectTrackedPartKeys(),
      afterTerminalCursorSaved: saveHandoffAfterCursor,
    });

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

  // Guarantee an unexpected defect, hard pass timeout, or unhandled failure after
  // recordAttemptStart never leaves last_completed_at NULL when the DB is reachable,
  // and always terminates strictly before STALE_IN_FLIGHT_TAKEOVER_MS.
  // recordAttemptStop filters on `last_completed_at IS NULL`, so a failure after
  // recordAttemptPublished cannot overwrite a completed publish.
  const boundedAttempt =
    hardDeadlineMs === undefined
      ? executeAttempt
      : Effect.gen(function* () {
          const remainingMs = Math.max(1, hardDeadlineMs - startedAt);

          const timed = yield* executeAttempt.pipe(
            Effect.timeoutOption(Duration.millis(remainingMs)),
          );

          if (Option.isSome(timed)) return timed.value;

          const abortedAt = yield* Clock.currentTimeMillis;

          let abortError = HARD_DEADLINE_ABORT_ERROR;

          // When a progress checkpoint is intact in R2, resume after the normal
          // 15s delay instead of burning a 2-hour failed attempt, capped at
          // MAX_CONSECUTIVE_HARD_DEADLINE_RESUMES so a genuine hang still stops.
          if (
            progressStore !== undefined &&
            hasIntactCheckpoint &&
            consecutiveHardDeadlines < MAX_CONSECUTIVE_HARD_DEADLINE_RESUMES
          ) {
            const loaded = yield* progressStore
              .load(day, source)
              .pipe(Effect.timeoutOption(HARD_DEADLINE_CLEANUP_TIMEOUT));

            if (
              Option.isSome(loaded) &&
              loaded.value.status === "found" &&
              loaded.value.checkpoint.source === source &&
              loaded.value.checkpoint.day === day
            ) {
              const nextHardDeadlines =
                Math.max(
                  consecutiveHardDeadlines,
                  loaded.value.checkpoint.consecutiveHardDeadlines ?? 0,
                ) + 1;

              if (nextHardDeadlines <= MAX_CONSECUTIVE_HARD_DEADLINE_RESUMES) {
                const saved = yield* progressStore
                  .save({
                    ...loaded.value.checkpoint,
                    consecutiveHardDeadlines: nextHardDeadlines,
                  })
                  .pipe(Effect.timeoutOption(HARD_DEADLINE_CLEANUP_TIMEOUT));

                if (Option.isSome(saved) && saved.value) {
                  abortError = formatHardDeadlineResumeError(nextHardDeadlines);
                }
              }
            }
          }

          yield* Effect.logWarning("Ingestion attempt aborted at hard pass deadline", {
            source,
            day,
            runId,
            startedAt,
            hardDeadlineMs,
            abortedAt,
            resumable: abortError !== HARD_DEADLINE_ABORT_ERROR,
          });

          const hardStopped = yield* recordAttemptStop({
            source,
            day,
            runId,
            completedAt: abortedAt,
            validationRejected: false,
            error: abortError,
            ...(requirePublishedDay ? { requirePublished: true } : undefined),
          }).pipe(
            Effect.timeoutOption(HARD_DEADLINE_CLEANUP_TIMEOUT),
            Effect.catchCause(() => Effect.succeed(Option.none())),
          );

          if (Option.isSome(hardStopped) && hardStopped.value !== null) {
            yield* maybeEmitTerminalFailure({
              status: "held",
              error: abortError,
              completedAt: abortedAt,
              validationRejected: false,
              recorded: hardStopped.value,
            }).pipe(
              Effect.timeoutOption(HARD_DEADLINE_CLEANUP_TIMEOUT),
              Effect.catchCause(() => Effect.void),
            );
            yield* notifyAttemptFailure("held", abortError, abortedAt);
          }

          return {
            source,
            day,
            runId,
            status: "held",
            error: abortError,
          } satisfies SourceRunOutcome;
        });

  return yield* boundedAttempt.pipe(
    Effect.onExit((exit) => {
      if (Exit.isSuccess(exit)) return Effect.void;

      return Effect.gen(function* () {
        const completedAt = yield* Clock.currentTimeMillis;
        const exitError = Cause.pretty(exit.cause).slice(0, 500);

        const exitStopped = yield* recordAttemptStop({
          source,
          day,
          runId,
          completedAt,
          validationRejected: false,
          error: exitError,
          ...(requirePublishedDay ? { requirePublished: true } : undefined),
        });

        if (exitStopped !== null) {
          yield* maybeEmitTerminalFailure({
            status: "held",
            error: exitError,
            completedAt,
            validationRejected: false,
            recorded: exitStopped,
          });
          yield* notifyAttemptFailure("held", exitError, completedAt);
        }
      }).pipe(Effect.timeoutOption(HARD_DEADLINE_CLEANUP_TIMEOUT), Effect.ignore);
    }),
  );
});
