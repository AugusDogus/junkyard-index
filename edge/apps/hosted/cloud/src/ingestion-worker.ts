import { createHash, timingSafeEqual } from "node:crypto";
import { RuntimeContext, Stack } from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import { reifyBoundConfigProvider } from "alchemy/Runtime";
import { IngestionSource } from "@junkyard-index/inventory/source";
import {
  Cause,
  Clock,
  Config,
  ConfigProvider,
  Duration,
  Effect,
  Layer,
  Option,
  Redacted,
  Result,
  Schema,
} from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import type { SqlClient } from "effect/sql";
import { requestDatabase } from "./infrastructure/database.ts";
import { workerBuild } from "./infrastructure/worker-build.ts";
import {
  DEFAULT_BETTER_STACK_STATUS_PAGE_ID,
  parseBetterStackProviders,
  reportBetterStackProvider,
  type BetterStackFetch,
  type ProviderReportState,
} from "./ingestion/better-stack-providers.ts";
import {
  filterLegacyEnabledSources,
  parseAutonomousSources,
} from "./ingestion/autonomous-coordinator.ts";
import {
  type AutorecyclerOrgGeoLedgerStore,
  type CheckpointStateStore,
  type KernelUsageLedgerStore,
  runSourceDailyIngestion,
  type ProgressCheckpointStore,
  type TerminalSourceFailure,
  type WeberbrothersDetailCacheStore,
  type YardDropGuardStore,
  type YardDropPreservedAlert,
} from "./ingestion/census-driver.ts";
import { emitOpsWebhook } from "./telemetry/ops-webhook.ts";
import {
  containerChunkRunner,
  httpChunkRunner,
  type ChunkRunnerSendResult,
} from "./ingestion/container-client.ts";
import { resolveUrgiisKeptYards, wrapUrgiisChunkRunner } from "./ingestion/urgiis-kept-yards.ts";
import { containerSecretHeader, IngestionContainerRunner } from "./ingestion/container-do.ts";
import {
  buildHttpRunnerChunkRequest,
  IngestionHttpRunner,
} from "./ingestion/http-runner-worker.ts";
import { HANDOFF_SNAPSHOTS_LIFECYCLE_RULES, handoffSnapshots } from "./ingestion/handoff-bucket.ts";
import {
  isPreviewIngestionStage,
  resolveIngestionStage,
  stageWorkerUrl,
} from "./ingestion/stage-isolation.ts";
import { handleRecordingUploadRequest, parseRecordingSources } from "./ingestion/recordings.ts";
import { isWorkerHttpSource } from "./ingestion/worker-http-sources.ts";
import {
  IngestionDay,
  type IngestionSourceDay,
  type SourceRunOutcome,
} from "./ingestion/contracts.ts";
import {
  listResumableSources,
  listSourceDays,
  listSourceLastPublishedAt,
} from "./ingestion/day-store.ts";
import {
  clearProgressCheckpoint,
  deleteBucketKeys,
  inspectProgressCheckpoint,
  mergeAutorecyclerOrgGeos,
  mergeKernelUsageEntries,
  mergeWeberbrothersDetailCache,
  parseDiagnosticsPath,
  parseHandoffPath,
  readAutorecyclerOrgGeos,
  readCheckpointState,
  readHandoffSnapshot,
  readKernelUsageEntries,
  readProgressCheckpoint,
  readRunDiagnostics,
  readStreamedVehiclePart,
  readTerminalCursor,
  readUrgiisCensusSeeds,
  readWeberbrothersDetailCache,
  readYardDropGuardState,
  storeCheckpointState,
  storeHandoffSnapshot,
  storeProgressCheckpoint,
  storeRunDiagnostics,
  storeStreamedVehiclePart,
  storeTerminalCursor,
  storeYardDropGuardState,
  type HandoffBucket,
  type TerminalCursorReadResult,
  type TerminalCursorRecord,
  type HandoffSnapshot,
} from "./ingestion/handoff-store.ts";
import { loadSourceCrawlContextData } from "./ingestion/source-context.ts";
import { createPassPublishLock } from "./ingestion/publish-lock.ts";
import { runCronStagingCleanup } from "./ingestion/staging-cleanup.ts";
import type { RunDiagnostics } from "./ingestion/run-diagnostics.ts";
import {
  createOperatorPassCoordinator,
  summarizePassResult,
  type ClearDrainResult,
  type DrainStateSnapshot,
  type EnqueueOperatorPassResult,
  type OperatorPassRequest,
  type OperatorPassStatusSnapshot,
  type OperatorPassStorage,
  type SetDrainResult,
} from "./ingestion/pass-runner.ts";
import { readPausedSources } from "./source-pause.ts";
import {
  activeInFlightSources,
  activeLargeSlotNames,
  activeLargeSources,
  dueSources,
  freeLargeSlotNames,
  MAX_CONCURRENT_LARGE_SOURCES,
  nextRetryAt,
  parseEnabledSources,
  partitionPassExecutions,
  passComplete,
  selectPassBatch,
  selectPassSources,
  STALE_IN_FLIGHT_TAKEOVER_MS,
} from "./ingestion/schedule.ts";

export class DailyIngestion extends Cloudflare.Worker<DailyIngestion, {}>()("DailyIngestion") {}

interface IngestionPassRunnerRpc extends Cloudflare.DurableObjectShape {
  readonly enqueue: (
    request: OperatorPassRequest,
  ) => Effect.Effect<EnqueueOperatorPassResult, never, RuntimeContext>;
  readonly getStatus: () => Effect.Effect<OperatorPassStatusSnapshot, never, RuntimeContext>;
  readonly getDrainState: () => Effect.Effect<DrainStateSnapshot, never, RuntimeContext>;
  readonly setDrain: (ttlMs?: number) => Effect.Effect<SetDrainResult, never, RuntimeContext>;
  readonly clearDrain: () => Effect.Effect<ClearDrainResult, never, RuntimeContext>;
}

class IngestionPassRunner extends Cloudflare.DurableObject<
  IngestionPassRunner,
  IngestionPassRunnerRpc
>()("IngestionPassRunner") {}

export { HANDOFF_SNAPSHOTS_LIFECYCLE_RULES };

const passCron = "*/5 4-23 * * *";
const CRON_BATCH_LIMIT = 24;
const CONTAINER_CONCURRENCY = 2;
const HTTP_WORKER_CONCURRENCY = 6;
export const SOFT_PASS_DEADLINE_MS = 7 * 60 * 1000;
export const CONTAINER_CHUNK_TIMEOUT_MS = 4 * 60 * 1000;

/**
 * Enforced hard timeout for a pass invocation. Strictly greater than
 * `SOFT_PASS_DEADLINE_MS + CONTAINER_CHUNK_TIMEOUT_MS` (11m) so healthy chunks
 * and staging finish normally, and strictly below both Cloudflare's 15m
 * cron/DO-alarm wall-clock limit and `STALE_IN_FLIGHT_TAKEOVER_MS` (20m) so a
 * live pass can mathematically never still be executing when a takeover begins.
 */
export const HARD_PASS_TIMEOUT_MS = 13 * 60 * 1000;
const PASS_OUTER_TIMEOUT_MS = HARD_PASS_TIMEOUT_MS + 30 * 1000;
const CONTAINER_CHUNK_TIMEOUT = Duration.millis(CONTAINER_CHUNK_TIMEOUT_MS);
const CONTAINER_STOP_TIMEOUT = "15 seconds" as const;
const OPERATOR_PASS_DO_NAME = "operator";

const LARGE_SOURCES = new Set<IngestionSource>([
  "hollanderstores",
  "pyp",
  "row52",
  "pullapart",
  "urgiis",
  "autorecycler",
  "calton",
  "pullnsave",
  "wrenchapart",
  "byot",
  "weberbrothers",
]);

const INCREMENTAL_CURSOR_SOURCES = new Set<IngestionSource>([
  "six03",
  "citymotors",
  "scotts",
  "denton",
  "calton",
  "jimsimport",
  "oem",
  "central",
  "northwest",
  "aplus",
  "chaz",
  "aviation",
  "urgiis",
  "byot",
  "vanderhaags",
]);

/** Sources whose own census deadline can span UTC midnight, with how many earlier
 * days' progress they continue. Single-day carryover sources (`resumeDays: 1`)
 * are bounded to at most 24 hours from crawl start in `census-driver.ts` (and
 * tighter connector lifetimes where configured: 8h for Hollander Stores and 18h
 * for BYOT). URG's cold census has three days (`URGIIS_RUN_DAYS`). */
export const RESUME_DAYS: Partial<Record<IngestionSource, number>> = {
  byot: 1,
  calton: 1,
  central: 1,
  hollanderstores: 1,
  pontiac: 1,
  pyp: 1,
  scotts: 1,
  urgiis: 2,
};

const operatorKey = Config.option(Config.Redacted("INGESTION_OPERATOR_KEY"));
const containerUrl = Config.option(Config.NonEmptyString("INGESTION_CONTAINER_URL"));
const containerSecret = Config.option(Config.Redacted("INGESTION_CONTAINER_SECRET"));
const enabledSourcesEnv = Config.option(Config.String("INGESTION_ENABLED_SOURCES"));
const autonomousSourcesEnv = Config.option(Config.String("AUTONOMOUS_CONTAINER_SOURCES"));
const recordingSourcesEnv = Config.option(Config.String("INGESTION_RECORDING_SOURCES"));
const betterStackProvidersEnv = Config.option(Config.Redacted("BETTERSTACK_PROVIDERS"));
const betterStackApiTokenEnv = Config.option(Config.Redacted("BETTERSTACK_API_TOKEN"));
const betterStackStatusPageIdEnv = Config.option(Config.String("BETTERSTACK_STATUS_PAGE_ID"));
const opsWebhookUrlEnv = Config.option(Config.Redacted("JUNKYARD_OPS_WEBHOOK_URL"));
const opsWebhookSecretEnv = Config.option(Config.Redacted("JUNKYARD_OPS_WEBHOOK_SECRET"));

function optionalNonEmptyRedacted(
  value: Option.Option<Redacted.Redacted<string>>,
): string | undefined {
  if (Option.isNone(value)) return undefined;
  const trimmed = Redacted.value(value.value).trim();

  return trimmed.length > 0 ? trimmed : undefined;
}

function parseOptionalStatusPageId(value: Option.Option<string>): number | undefined {
  if (Option.isNone(value)) return undefined;
  const trimmed = value.value.trim();

  if (trimmed.length === 0) return undefined;

  if (!/^[1-9]\d*$/u.test(trimmed)) return undefined;

  return Number(trimmed);
}

// Durable Object exports capture `Platform.make`'s init-phase `ConfigProvider`
// interceptor, whose `ctx.get(key)` runs `JSON.parse` on raw env strings and
// turns JSON/numeric configs (`BETTERSTACK_PROVIDERS`, `BETTERSTACK_STATUS_PAGE_ID`)
// into non-strings. Restore the exact `WorkerBridge` runtime `ConfigProvider`
// from `WorkerEnvironment` so DO passes read every config identically to cron runs.
export const workerEnvConfigLayer = Effect.map(Cloudflare.WorkerEnvironment, (env) =>
  ConfigProvider.layer(
    ConfigProvider.orElse(
      ConfigProvider.fromUnknown({ ALCHEMY_PHASE: "runtime" }),
      reifyBoundConfigProvider(ConfigProvider.fromUnknown(env), env),
    ),
  ),
);

export const reportBetterStackStatus = (
  source: IngestionSource,
  state: ProviderReportState,
  fetchImpl?: BetterStackFetch,
) =>
  Effect.gen(function* () {
    const rawProviders = optionalNonEmptyRedacted(yield* betterStackProvidersEnv);

    if (rawProviders === undefined) return;

    const providers = yield* parseBetterStackProviders(rawProviders);
    const apiToken = optionalNonEmptyRedacted(yield* betterStackApiTokenEnv);
    const pageId = parseOptionalStatusPageId(yield* betterStackStatusPageIdEnv);

    yield* reportBetterStackProvider({
      providers,
      apiToken,
      statusPageId: pageId ?? DEFAULT_BETTER_STACK_STATUS_PAGE_ID,
      source,
      state,
      fetchImpl,
    });
  }).pipe(
    Effect.tapCause((cause) =>
      Effect.logWarning("Better Stack provider status report failed", {
        source,
        state,
        cause: Cause.pretty(cause),
      }),
    ),
    Effect.ignore,
  );

const RunRequest = Schema.Struct({
  day: Schema.optionalKey(IngestionDay),
  sources: Schema.optionalKey(Schema.Array(IngestionSource)),
  maxSources: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 94 }))),
  republish: Schema.optionalKey(Schema.Boolean),
});

const DrainRequest = Schema.Struct({
  active: Schema.optionalKey(Schema.Boolean),
  ttlMs: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER)),
  ),
});

const DrainRequestFromJson = Schema.fromJsonString(DrainRequest);

export interface DrainEndpointDispatch<E = never> {
  readonly setDrain: (ttlMs?: number) => Effect.Effect<SetDrainResult>;
  readonly clearDrain: () => Effect.Effect<ClearDrainResult>;
  readonly getActiveSources: () => Effect.Effect<readonly IngestionSource[], E>;
}

export function handleDrainRequest<E = never>(
  method: "POST" | "DELETE",
  body: typeof DrainRequest.Type,
  dispatch: DrainEndpointDispatch<E>,
) {
  return Effect.gen(function* () {
    const activeSources = yield* dispatch.getActiveSources();

    if (method === "DELETE" || body.active === false) {
      const cleared = yield* dispatch.clearDrain();

      return {
        status: 200 as const,
        body: {
          ...cleared,
          activeSources,
        },
      };
    }

    const drained = yield* dispatch.setDrain(body.ttlMs);

    return {
      status: 200 as const,
      body: {
        ...drained,
        activeSources,
      },
    };
  });
}

export function runCronTickWithDrain<A, E, R>(params: {
  readonly day: typeof IngestionDay.Type;
  readonly getDrainState: () => Effect.Effect<DrainStateSnapshot>;
  readonly executePass: () => Effect.Effect<A, E, R>;
}) {
  return Effect.gen(function* () {
    const drain = yield* params.getDrainState();

    if (drain.active) {
      return {
        day: params.day,
        status: "draining" as const,
        drainUntil: drain.drainUntil,
        dueCount: 0,
        processedCount: 0,
        outcomes: [],
      };
    }

    return yield* params.executePass();
  });
}

export function planRunRequest(body: typeof RunRequest.Type, currentDay: typeof IngestionDay.Type) {
  return Effect.gen(function* () {
    if (body.day !== undefined && body.day !== currentDay) {
      return yield* Effect.fail("Requested day does not match the current UTC day.");
    }

    const republish = body.republish ?? false;

    if (republish && (body.sources === undefined || body.sources.length === 0)) {
      return yield* Effect.fail("Republish requests require an explicit non-empty sources array.");
    }

    let passInput: PassInput = { day: currentDay, republish };

    if (body.sources !== undefined) passInput = { ...passInput, requestedSources: body.sources };

    if (body.maxSources !== undefined) passInput = { ...passInput, maxSources: body.maxSources };

    return passInput;
  });
}

export interface OperatorRunDispatch {
  readonly isConfigured: boolean;
  readonly enabledSources: readonly IngestionSource[];
  readonly enqueue: (request: OperatorPassRequest) => Effect.Effect<EnqueueOperatorPassResult>;
}

export interface OperatorRunHttpResponse {
  readonly status: 200 | 202 | 400 | 403 | 429;
  readonly body: unknown;
}

export function handleOperatorRunRequest(
  body: typeof RunRequest.Type,
  currentDay: typeof IngestionDay.Type,
  dispatch: OperatorRunDispatch,
): Effect.Effect<OperatorRunHttpResponse> {
  return Effect.gen(function* () {
    const parsed = yield* planRunRequest(body, currentDay).pipe(Effect.result);

    if (Result.isFailure(parsed)) {
      return {
        status: 400 as const,
        body: { error: parsed.failure },
      };
    }

    if (!dispatch.isConfigured) {
      return {
        status: 200 as const,
        body: { day: currentDay, status: "unconfigured" as const, outcomes: [] },
      };
    }

    const planned = parsed.success;
    const selected = selectPassSources(dispatch.enabledSources, planned.requestedSources);

    if (selected === null) {
      return {
        status: 403 as const,
        body: { day: currentDay, status: "not_enrolled" as const, outcomes: [] },
      };
    }

    if (selected.length === 0) {
      return {
        status: 200 as const,
        body: { day: currentDay, status: "disabled" as const, outcomes: [] },
      };
    }

    const request: OperatorPassRequest = {
      day: planned.day,
      republish: planned.republish ?? false,
      ...(planned.requestedSources !== undefined ? { sources: selected } : undefined),
      ...(planned.maxSources !== undefined ? { maxSources: planned.maxSources } : undefined),
    };

    const enqueued = yield* dispatch.enqueue(request);

    if (!enqueued.accepted) {
      return {
        status: 429 as const,
        body: {
          error: `Operator pass queue is full (max ${enqueued.maxQueued} queued passes).`,
          maxQueued: enqueued.maxQueued,
        },
      };
    }

    return {
      status: 202 as const,
      body: {
        passId: enqueued.pass.passId,
        status: enqueued.pass.status,
        day: enqueued.pass.day,
        ...(enqueued.pass.sources !== undefined ? { sources: enqueued.pass.sources } : undefined),
        ...(enqueued.pass.maxSources !== undefined
          ? { maxSources: enqueued.pass.maxSources }
          : undefined),
        republish: enqueued.pass.republish,
        enqueuedAt: enqueued.pass.enqueuedAt,
        queuePosition: enqueued.queuePosition,
      },
    };
  });
}

function sha256Bytes(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

function authorized(
  header: string | undefined,
  expected: Option.Option<Redacted.Redacted<string>>,
): boolean {
  if (Option.isNone(expected) || !header?.startsWith("Bearer ")) return false;
  const presented = header.slice("Bearer ".length).trim();

  if (!presented) return false;

  return timingSafeEqual(sha256Bytes(presented), sha256Bytes(Redacted.value(expected.value)));
}

function utcDay(nowMs: number): typeof IngestionDay.Type {
  const iso = new Date(nowMs).toISOString().slice(0, 10);

  return Schema.decodeUnknownSync(IngestionDay)(iso);
}

export function createSourceProgressStore(
  handoffBucket: HandoffBucket,
  source: IngestionSource,
): ProgressCheckpointStore {
  const baseStore: ProgressCheckpointStore = {
    load: (day, checkpointSource) => readProgressCheckpoint(handoffBucket, day, checkpointSource),
    save: (checkpoint) =>
      storeProgressCheckpoint(handoffBucket, checkpoint).pipe(
        Effect.as(true),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("Failed to save ingestion progress checkpoint to R2", {
                source: checkpoint.source,
                day: checkpoint.day,
                cause: Cause.pretty(cause).slice(0, 500),
              }).pipe(Effect.as(false)),
        ),
      ),
    clear: (day, checkpointSource, options) =>
      clearProgressCheckpoint(handoffBucket, day, checkpointSource, options).pipe(Effect.ignore),
  };

  if (!LARGE_SOURCES.has(source)) return baseStore;

  return {
    ...baseStore,
    writePart: (key, vehicles) => storeStreamedVehiclePart(handoffBucket, key, vehicles),
    readPart: (key) => readStreamedVehiclePart(handoffBucket, key),
    deleteParts: (keys) => deleteBucketKeys(handoffBucket, keys).pipe(Effect.ignore),
  };
}

export function buildIngestionStatusPayload(params: {
  readonly day: typeof IngestionDay.Type;
  readonly enabled: readonly IngestionSource[];
  readonly paused: ReadonlySet<string>;
  readonly days: readonly IngestionSourceDay[];
  readonly nowMs: number;
  readonly lastPublishedAt: ReadonlyMap<IngestionSource, number>;
  readonly resumableSources: ReadonlySet<IngestionSource>;
  readonly operatorPasses: OperatorPassStatusSnapshot | null;
  readonly activeSources?: readonly IngestionSource[];
}) {
  const due = dueSources({
    days: params.days,
    enabledSources: params.enabled,
    pausedSources: params.paused,
    nowMs: params.nowMs,
    lastPublishedAt: params.lastPublishedAt,
    resumableSources: params.resumableSources,
    largeSources: LARGE_SOURCES,
  });

  const activeLarge = activeLargeSources({
    days: params.days,
    largeSources: LARGE_SOURCES,
    nowMs: params.nowMs,
  });

  const busyLargeSlots = activeLargeSlotNames({
    days: params.days,
    largeSources: LARGE_SOURCES,
    nowMs: params.nowMs,
    maxConcurrentLargeSources: MAX_CONCURRENT_LARGE_SOURCES,
  });

  const freeLargeSlots = freeLargeSlotNames({
    busyLargeSlots,
    maxConcurrentLargeSources: MAX_CONCURRENT_LARGE_SOURCES,
  });

  const activeSources = params.activeSources ?? activeInFlightSources(params.days, params.nowMs);
  const drainUntil = params.operatorPasses?.drainUntil ?? null;
  const drainActive = drainUntil !== null && params.nowMs < drainUntil;

  return {
    day: params.day,
    enabledCount: params.enabled.length,
    pausedCount: params.paused.size,
    due,
    largeSlots: {
      capacity: MAX_CONCURRENT_LARGE_SOURCES,
      busy: [...busyLargeSlots].sort(),
      free: freeLargeSlots,
      activeSources: activeLarge,
      heldDueSources:
        freeLargeSlots.length === 0 ? due.filter((source) => LARGE_SOURCES.has(source)) : [],
    },
    nextRetryAt: nextRetryAt({
      days: params.days,
      enabledSources: params.enabled,
      pausedSources: params.paused,
    }),
    complete: passComplete({
      days: params.days,
      enabledSources: params.enabled,
      pausedSources: params.paused,
    }),
    days: params.days,
    operatorPasses: params.operatorPasses,
    drain: {
      active: drainActive,
      drainUntil: drainActive ? drainUntil : null,
      activeSources,
      activeOperatorPass: params.operatorPasses?.active?.passId ?? null,
    },
  };
}

export function planPassExecution(params: {
  readonly day: typeof IngestionDay.Type;
  readonly due: readonly IngestionSource[];
  readonly days: readonly IngestionSourceDay[];
  readonly nowMs: number;
  readonly explicitRequest: boolean;
  readonly maxSources?: number | undefined;
  readonly isHttpSource: (source: IngestionSource) => boolean;
  readonly containerConcurrency?: number | undefined;
  readonly httpConcurrency?: number | undefined;
}) {
  const activeLarge = activeLargeSources({
    days: params.days,
    largeSources: LARGE_SOURCES,
    nowMs: params.nowMs,
  });

  const busyLargeSlots = activeLargeSlotNames({
    days: params.days,
    largeSources: LARGE_SOURCES,
    nowMs: params.nowMs,
    maxConcurrentLargeSources: MAX_CONCURRENT_LARGE_SOURCES,
  });

  const batch = selectPassBatch({
    due: params.due,
    maxSources: params.maxSources,
    largeSources: LARGE_SOURCES,
    maxConcurrentLargeSources: MAX_CONCURRENT_LARGE_SOURCES,
    explicitRequest: params.explicitRequest,
    activeLargeCount: activeLarge.length,
    days: params.days,
    nowMs: params.nowMs,
  });

  const selectedSet = new Set(batch);
  const selectedLarge = batch.filter((source) => LARGE_SOURCES.has(source));

  const largeSlotsExhausted =
    activeLarge.length + selectedLarge.length >= MAX_CONCURRENT_LARGE_SOURCES;

  const heldLargeSources =
    params.explicitRequest && largeSlotsExhausted
      ? params.due.filter((source) => LARGE_SOURCES.has(source) && !selectedSet.has(source))
      : [];

  const busyLargeSourceNames = [...activeLarge, ...selectedLarge];

  const busySummary =
    busyLargeSourceNames.length > 0
      ? busyLargeSourceNames.join(", ")
      : `${MAX_CONCURRENT_LARGE_SOURCES} active`;

  const heldLargeOutcomes: readonly SourceRunOutcome[] = heldLargeSources.map((source) => ({
    source,
    day: params.day,
    runId: `cf-${source}-${params.day}-${params.nowMs}-held-busy-large-slot`,
    status: "held",
    error: `Held: all ${MAX_CONCURRENT_LARGE_SOURCES} large container slots are busy (${busySummary}); will run once a large slot frees.`,
  }));

  const executionLanes = partitionPassExecutions({
    batch,
    isHttpSource: params.isHttpSource,
    largeSources: LARGE_SOURCES,
    busyLargeSlots,
    maxConcurrentLargeSources: MAX_CONCURRENT_LARGE_SOURCES,
    containerConcurrency: params.containerConcurrency ?? CONTAINER_CONCURRENCY,
    httpConcurrency: params.httpConcurrency ?? HTTP_WORKER_CONCURRENCY,
    days: params.days,
  });

  return {
    activeLarge,
    busyLargeSlots,
    batch,
    heldLargeSources,
    heldLargeOutcomes,
    executionLanes,
  };
}

interface PassInput {
  readonly day: typeof IngestionDay.Type;
  readonly requestedSources?: readonly IngestionSource[];
  readonly maxSources?: number;
  readonly republish?: boolean;
}

export const runDuePass = Effect.fnUntraced(function* <DbErr>(
  params: PassInput,
  database: Layer.Layer<SqlClient.SqlClient, DbErr>,
  callHttpWorker: (body: string, authorization: string) => Effect.Effect<ChunkRunnerSendResult>,
  callContainer: (
    slotName: string,
    body: string,
    authorization: string,
  ) => Effect.Effect<{ readonly status: number; readonly text: string }>,
  stopContainer: (slotName: string) => Effect.Effect<void>,
  saveHandoff: (snapshot: HandoffSnapshot) => Effect.Effect<void>,
  saveDiagnostics: (diagnostics: RunDiagnostics) => Effect.Effect<void>,
  saveTerminalCursor: (record: TerminalCursorRecord) => Effect.Effect<boolean>,
  loadPreviousCursorRecord: (source: IngestionSource) => Effect.Effect<TerminalCursorReadResult>,
  progressStoreForSource: (source: IngestionSource) => ProgressCheckpointStore,
  checkpointStateStore: CheckpointStateStore,
  kernelUsageStore: KernelUsageLedgerStore,
  autorecyclerOrgGeoStore: AutorecyclerOrgGeoLedgerStore,
  weberbrothersDetailCacheStore: WeberbrothersDetailCacheStore,
  yardDropGuardStore: YardDropGuardStore,
  loadUrgiisCensusSeeds: () => Effect.Effect<Readonly<Record<string, string>>>,
  reportProviderStatus: (
    source: IngestionSource,
    state: ProviderReportState,
  ) => Effect.Effect<void>,
  checkDrain: () => Effect.Effect<boolean>,
  options?: {
    readonly runSource?: typeof runSourceDailyIngestion;
  },
) {
  const baseUrl = yield* containerUrl;
  const secret = yield* containerSecret;

  if (Option.isNone(secret))
    return {
      day: params.day,
      status: "unconfigured" as const,
      outcomes: [],
    };

  const rawEnabled = yield* enabledSourcesEnv;

  const autonomousRunners = parseAutonomousSources(
    Option.getOrUndefined(yield* autonomousSourcesEnv),
  );

  const recordingSources = parseRecordingSources(Option.getOrUndefined(yield* recordingSourcesEnv));

  const enabled = selectPassSources(
    filterLegacyEnabledSources(
      parseEnabledSources(Option.getOrUndefined(rawEnabled)),
      autonomousRunners,
    ),
    params.requestedSources,
  );

  if (enabled === null) return { day: params.day, status: "not_enrolled" as const, outcomes: [] };

  if (!enabled.length) return { day: params.day, status: "disabled" as const, outcomes: [] };

  if (yield* checkDrain()) {
    return {
      day: params.day,
      status: "draining" as const,
      dueCount: 0,
      processedCount: 0,
      drained: true,
      outcomes: [],
    };
  }

  let drainedDuringPass = false;

  const shouldDrain = () =>
    checkDrain().pipe(
      Effect.tap((active) =>
        active
          ? Effect.sync(() => {
              drainedDuringPass = true;
            })
          : Effect.void,
      ),
    );

  const nowMs = yield* Clock.currentTimeMillis;
  const passDeadlineMs = nowMs + SOFT_PASS_DEADLINE_MS;
  const hardPassDeadlineMs = nowMs + HARD_PASS_TIMEOUT_MS;

  const { days, paused, lastPublishedAt, resumableSources } = yield* Effect.gen(function* () {
    const days = yield* listSourceDays(params.day);
    const paused = yield* readPausedSources(nowMs);
    const lastPublishedAt = yield* listSourceLastPublishedAt();
    const resumableSources = yield* listResumableSources(params.day, RESUME_DAYS);

    return { days, paused, lastPublishedAt, resumableSources };
  }).pipe(Effect.provide(database));

  const republish = params.republish ?? false;

  const due = dueSources({
    days,
    enabledSources: filterLegacyEnabledSources(enabled, autonomousRunners, [], days),
    pausedSources: paused,
    nowMs,
    lastPublishedAt,
    resumableSources,
    largeSources: LARGE_SOURCES,
    republish,
  });

  // Partition large container sources onto dedicated slots (`pool-large-1`,
  // `pool-large-2`), small container sources onto `pool-0..pool-1` (bounded by
  // CONTAINER_CONCURRENCY = 2, keeping total active containers <= 4 within
  // MAX_INSTANCES = 6), large pure-HTTP sources onto `http-large-1..2`, and
  // small pure-HTTP sources onto `http-0..http-5`. Each container slot stops
  // immediately when its lane finishes so idle containers never bill.
  const useExternalContainerUrl = Option.isSome(baseUrl);

  const { heldLargeSources, heldLargeOutcomes, executionLanes } = planPassExecution({
    day: params.day,
    due,
    days,
    nowMs,
    explicitRequest: params.requestedSources !== undefined,
    maxSources: params.maxSources,
    isHttpSource: (source) => !useExternalContainerUrl && isWorkerHttpSource(source),
  });

  const withPublishLock = createPassPublishLock();
  const runSource = options?.runSource ?? runSourceDailyIngestion;

  const emptyLaneResults: readonly (readonly SourceRunOutcome[])[] = [];

  const laneResults =
    executionLanes.length === 0
      ? emptyLaneResults
      : yield* Effect.forEach(
          executionLanes,
          (lane) => {
            const slotName = lane.slotName;
            let usedContainer = false;

            return Effect.gen(function* () {
              const laneOutcomes: SourceRunOutcome[] = [];

              for (const source of lane.sources) {
                if (yield* shouldDrain()) break;

                const currentMs = yield* Clock.currentTimeMillis;

                if (currentMs >= passDeadlineMs) break;

                const runId = slotName.startsWith("pool-large-")
                  ? `cf-${source}-${params.day}-${currentMs}-${slotName}`
                  : `cf-${source}-${params.day}-${currentMs}`;

                const baseRunner = Option.isSome(baseUrl)
                  ? httpChunkRunner(baseUrl.value, secret.value)
                  : isWorkerHttpSource(source)
                    ? containerChunkRunner((body) =>
                        callHttpWorker(body, containerSecretHeader(secret.value)),
                      )
                    : containerChunkRunner((body) => {
                        usedContainer = true;

                        return callContainer(slotName, body, containerSecretHeader(secret.value));
                      });

                const runner =
                  source === "urgiis"
                    ? wrapUrgiisChunkRunner(baseRunner, (specs) =>
                        resolveUrgiisKeptYards(specs).pipe(Effect.provide(database)),
                      )
                    : baseRunner;

                const runParams: Parameters<typeof runSourceDailyIngestion>[0] = {
                  source,
                  day: params.day,
                  runId,
                  runner,
                  deadlineMs: passDeadlineMs,
                  hardDeadlineMs: hardPassDeadlineMs,
                  republish,
                  progressStore: progressStoreForSource(source),
                  checkpointStateStore,
                  kernelUsageStore,
                  autorecyclerOrgGeoStore,
                  weberbrothersDetailCacheStore,
                  yardDropGuardStore,
                  loadUrgiisCensusSeeds,
                  loadSourceContext: () =>
                    loadSourceCrawlContextData(source).pipe(Effect.provide(database)),
                  resumeDays: RESUME_DAYS[source] ?? 0,
                  withPublishLock,
                  shouldDrain,
                  ...(recordingSources.has(source) ? { recordingEnabled: true } : undefined),
                  onPublished: saveHandoff,
                  onDiagnostics: saveDiagnostics,
                  onProviderStatus: (state) => reportProviderStatus(source, state),
                  onYardDropPreserved: (alert: YardDropPreservedAlert) =>
                    emitOpsWebhook({
                      event: "ingestion.yard_drop_preserved",
                      key: `${alert.source}:${alert.yard}:${alert.day}`,
                      data: {
                        source: alert.source,
                        yard: alert.yard,
                        day: alert.day,
                        priorAccepted: alert.priorAccepted,
                        observedCount: alert.observedCount,
                        dropPercent: alert.dropPercent,
                        heldDays: alert.heldDays,
                        confirmationDaysRequired: alert.confirmationDaysRequired,
                        remainingDaysToConfirm: alert.remainingDaysToConfirm,
                        reason: alert.reason,
                      },
                    }),
                  onTerminalFailure: (failure: TerminalSourceFailure) =>
                    emitOpsWebhook({
                      event: "ingestion.source_exhausted",
                      key: `${failure.source}:${failure.day}`,
                      data: {
                        source: failure.source,
                        day: failure.day,
                        status: failure.status,
                        failedAttempts: failure.failedAttempts,
                        error: failure.error,
                      },
                    }),
                };

                const outcome = yield* runSource(
                  INCREMENTAL_CURSOR_SOURCES.has(source)
                    ? {
                        ...runParams,
                        loadPreviousCursorRecord: () => loadPreviousCursorRecord(source),
                        onTerminalCursor: saveTerminalCursor,
                      }
                    : runParams,
                ).pipe(
                  Effect.provide(database),
                  Effect.catchCause((cause) => {
                    const pretty = Cause.pretty(cause);

                    return Effect.logError(
                      `Daily ingestion source failed (${source} ${runId}): ${pretty.slice(0, 240)}`,
                      {
                        source,
                        day: params.day,
                        runId,
                        cause: pretty,
                      },
                    ).pipe(
                      Effect.as({
                        source,
                        day: params.day,
                        runId,
                        status: "held",
                        error: pretty.slice(0, 500),
                      } satisfies SourceRunOutcome),
                    );
                  }),
                );

                laneOutcomes.push(outcome);
              }

              return laneOutcomes;
            }).pipe(
              Effect.ensuring(
                Effect.suspend(() => (usedContainer ? stopContainer(slotName) : Effect.void)),
              ),
            );
          },
          { concurrency: Math.max(1, executionLanes.length) },
        ).pipe(
          Effect.timeoutOption(Duration.millis(PASS_OUTER_TIMEOUT_MS)),
          Effect.flatMap((timed) => {
            if (Option.isSome(timed)) return Effect.succeed(timed.value);

            const emptyLanes: readonly (readonly SourceRunOutcome[])[] = [];

            return Effect.logWarning("Daily ingestion pass aborted at outer hard timeout", {
              day: params.day,
              hardTimeoutMs: HARD_PASS_TIMEOUT_MS,
              outerTimeoutMs: PASS_OUTER_TIMEOUT_MS,
            }).pipe(Effect.as(emptyLanes));
          }),
        );

  const executedOutcomes = laneResults.flat();
  const outcomes = [...executedOutcomes, ...heldLargeOutcomes];

  return {
    day: params.day,
    status: "ok" as const,
    dueCount: due.length,
    processedCount: executedOutcomes.length,
    ...(heldLargeSources.length > 0 ? { heldLargeSources } : undefined),
    drained: drainedDuringPass,
    outcomes,
  };
});

// Cloudflare Workers placement (`placement.region`) only applies to default
// `fetch()` invocations, never to Service Binding RPC methods or `scheduled()`.
// Bind `IngestionHttpRunner` via HTTP Service Binding `fetch()` so cron passes
// running on non-US colos execute pure-HTTP crawls in the US-placed HTTP runner.
export const bindDailyIngestionHttpRunner = <R>(
  httpRunner: Effect.Effect<Cloudflare.Worker, never, R>,
) =>
  Effect.gen(function* () {
    const httpRunnerWorker = yield* httpRunner;

    const fetchHttpRunner = yield* Cloudflare.Workers.Fetch(httpRunnerWorker).pipe(
      Effect.provide(Cloudflare.Workers.FetchBinding),
    );

    return (body: string, authorization: string) =>
      Effect.gen(function* () {
        const response = yield* fetchHttpRunner(
          buildHttpRunnerChunkRequest(body, authorization),
        ).pipe(Effect.provide(RuntimeContext.phantom));

        const text = yield* response.text;
        const placement = response.headers["cf-placement"]?.trim() || undefined;
        const cfRay = response.headers["cf-ray"]?.trim() || undefined;
        const upstreamCfRay = response.headers["x-ingestion-upstream-cf-ray"]?.trim() || undefined;

        return {
          status: response.status,
          text,
          runnerLabel: "HTTP worker" as const,
          placement,
          cfRay,
          upstreamCfRay,
        } satisfies ChunkRunnerSendResult;
      }).pipe(
        Effect.timeout(CONTAINER_CHUNK_TIMEOUT),
        Effect.catchCause((cause) =>
          Effect.succeed({
            status: 503,
            text: `Ingestion HTTP runner Worker failed: ${String(cause)}`,
            runnerLabel: "HTTP worker" as const,
          } satisfies ChunkRunnerSendResult),
        ),
      );
  });

export const dailyIngestionProps = Effect.gen(function* () {
  const stageConfig = yield* resolveIngestionStage;
  const workerUrl = yield* stageWorkerUrl(stageConfig);
  const env: Record<string, string> = {};
  const op = yield* operatorKey;
  const url = yield* containerUrl;
  const sec = yield* containerSecret;
  const enabled = yield* enabledSourcesEnv;
  const recordingSources = yield* recordingSourcesEnv;

  env.INGESTION_WORKER_URL = workerUrl;

  if (Option.isSome(op)) env.INGESTION_OPERATOR_KEY = Redacted.value(op.value);

  if (Option.isSome(url)) env.INGESTION_CONTAINER_URL = url.value;

  if (Option.isSome(sec)) env.INGESTION_CONTAINER_SECRET = Redacted.value(sec.value);

  if (Option.isSome(enabled)) env.INGESTION_ENABLED_SOURCES = enabled.value;

  if (Option.isSome(recordingSources)) env.INGESTION_RECORDING_SOURCES = recordingSources.value;

  if (stageConfig.kind !== "preview") {
    const bsProviders = optionalNonEmptyRedacted(yield* betterStackProvidersEnv);
    const bsApiToken = optionalNonEmptyRedacted(yield* betterStackApiTokenEnv);
    const opsUrl = optionalNonEmptyRedacted(yield* opsWebhookUrlEnv);
    const opsSecret = optionalNonEmptyRedacted(yield* opsWebhookSecretEnv);

    const bsStatusPageId = parseOptionalStatusPageId(yield* betterStackStatusPageIdEnv);

    if (bsProviders !== undefined) env.BETTERSTACK_PROVIDERS = bsProviders;

    if (bsApiToken !== undefined) env.BETTERSTACK_API_TOKEN = bsApiToken;

    if (bsStatusPageId !== undefined) env.BETTERSTACK_STATUS_PAGE_ID = String(bsStatusPageId);

    if (opsUrl !== undefined && opsSecret !== undefined) {
      env.JUNKYARD_OPS_WEBHOOK_URL = opsUrl;
      env.JUNKYARD_OPS_WEBHOOK_SECRET = opsSecret;
    }
  }

  return {
    name: stageConfig.dailyIngestionWorkerName,
    main: import.meta.url,
    build: workerBuild,
    workersDev: true,
    compatibility: { date: "2026-09-08", flags: ["nodejs_compat" as const] },
    limits: { cpuMs: 300_000 },
    ...(stageConfig.cronEnabled ? undefined : { crons: [] }),
    env,
  };
});

export default DailyIngestion.make(
  Effect.gen(function* () {
    if (globalThis.__ALCHEMY_RUNTIME__) return { main: import.meta.url };

    return yield* dailyIngestionProps.pipe(Effect.orDie);
  }),
  Effect.gen(function* () {
    const database = yield* requestDatabase;
    const callHttpWorker = yield* bindDailyIngestionHttpRunner(IngestionHttpRunner);
    const containerNamespace = yield* IngestionContainerRunner;

    const handoffBucket = yield* Cloudflare.R2.ReadWriteBucket(handoffSnapshots).pipe(
      Effect.provide(Cloudflare.R2.ReadWriteBucketBinding),
    );

    const saveHandoff = (snapshot: HandoffSnapshot) =>
      storeHandoffSnapshot(handoffBucket, snapshot).pipe(
        Effect.asVoid,
        Effect.tapCause(() =>
          Effect.logWarning("Failed to write ingestion handoff snapshot to R2", {
            source: snapshot.source,
            day: snapshot.day,
          }),
        ),
        Effect.ignore,
      );

    const saveTerminalCursor = (record: TerminalCursorRecord) =>
      storeTerminalCursor(handoffBucket, record).pipe(
        Effect.tap((stored) =>
          stored
            ? Effect.void
            : Effect.logWarning(
                "Skipped ingestion terminal cursor write because payload exceeded size limit",
                {
                  source: record.source,
                  day: record.day,
                },
              ),
        ),
        Effect.tapCause((cause) =>
          Effect.logWarning("Failed to write ingestion terminal cursor to R2", {
            source: record.source,
            day: record.day,
            cause: Cause.pretty(cause).slice(0, 500),
          }),
        ),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed(false),
        ),
      );

    const saveDiagnostics = (diagnostics: RunDiagnostics) =>
      storeRunDiagnostics(handoffBucket, diagnostics).pipe(
        Effect.asVoid,
        Effect.tapCause((cause) =>
          Effect.logWarning("Failed to write ingestion run diagnostics to R2", {
            source: diagnostics.source,
            day: diagnostics.day,
            runId: diagnostics.runId,
            outcome: diagnostics.outcome,
            cause: Cause.pretty(cause).slice(0, 500),
          }),
        ),
        Effect.ignore,
      );

    const loadPreviousCursorRecord = (source: IngestionSource) =>
      readTerminalCursor(handoffBucket, source);

    const progressStoreForSource = (source: IngestionSource) =>
      createSourceProgressStore(handoffBucket, source);

    const checkpointStateStore: CheckpointStateStore = {
      load: (path) => readCheckpointState(handoffBucket, path),
      save: (path, packed) => storeCheckpointState(handoffBucket, path, packed),
      delete: (paths) => deleteBucketKeys(handoffBucket, paths).pipe(Effect.ignore),
    };

    const kernelUsageStore: KernelUsageLedgerStore = {
      load: (source, month) => readKernelUsageEntries(handoffBucket, source, month),
      merge: (source, month, events) =>
        mergeKernelUsageEntries(handoffBucket, source, month, events).pipe(
          Effect.tapCause((cause) =>
            Effect.logWarning("Failed to update Kernel usage ledger in R2", {
              source,
              month,
              cause: Cause.pretty(cause).slice(0, 500),
            }),
          ),
          Effect.ignore,
        ),
    };

    const autorecyclerOrgGeoStore: AutorecyclerOrgGeoLedgerStore = {
      load: () =>
        readAutorecyclerOrgGeos(handoffBucket).pipe(
          Effect.tapCause((cause) =>
            Effect.logWarning("Failed to read AutoRecycler org geo cache from R2", {
              cause: Cause.pretty(cause).slice(0, 500),
            }),
          ),
          Effect.catchCause(() => Effect.succeed([])),
        ),
      merge: (updates) =>
        mergeAutorecyclerOrgGeos(handoffBucket, updates).pipe(
          Effect.tapCause((cause) =>
            Effect.logWarning("Failed to update AutoRecycler org geo cache in R2", {
              count: updates.length,
              cause: Cause.pretty(cause).slice(0, 500),
            }),
          ),
          Effect.ignore,
        ),
    };

    const weberbrothersDetailCacheStore: WeberbrothersDetailCacheStore = {
      load: (nowMs) => readWeberbrothersDetailCache(handoffBucket, nowMs),
      merge: (updates, nowMs) =>
        mergeWeberbrothersDetailCache(handoffBucket, updates, nowMs).pipe(
          Effect.tapCause((cause) =>
            Effect.logWarning("Failed to update Weber Brothers detail cache in R2", {
              count: Object.keys(updates).length,
              cause: Cause.pretty(cause).slice(0, 500),
            }),
          ),
          Effect.ignore,
        ),
    };

    const yardDropGuardStore: YardDropGuardStore = {
      load: (source) => readYardDropGuardState(handoffBucket, source),
      save: (source, yards, nowMs) =>
        storeYardDropGuardState(handoffBucket, source, yards, nowMs).pipe(
          Effect.tapCause((cause) =>
            Effect.logWarning("Failed to persist yard drop guard state in R2", {
              source,
              cause: Cause.pretty(cause).slice(0, 500),
            }),
          ),
          Effect.ignore,
        ),
    };

    const loadUrgiisCensusSeeds = () =>
      readUrgiisCensusSeeds(handoffBucket).pipe(
        Effect.tapCause((cause) =>
          Effect.logWarning("Failed to load URG IIS census seeds from R2", {
            cause: Cause.pretty(cause).slice(0, 500),
          }),
        ),
        Effect.catchCause(() => Effect.succeed({})),
      );

    const callContainer = (slotName: string, body: string, authorization: string) =>
      containerNamespace
        .getByName(slotName)
        .runChunk(body, authorization)
        .pipe(
          Effect.provide(RuntimeContext.phantom),
          Effect.timeout(CONTAINER_CHUNK_TIMEOUT),
          Effect.catchCause((cause) =>
            Effect.succeed({
              status: 503,
              text: `Ingestion container Durable Object failed: ${String(cause)}`,
            }),
          ),
        );

    const stopContainer = (slotName: string) =>
      containerNamespace
        .getByName(slotName)
        .stop()
        .pipe(
          Effect.provide(RuntimeContext.phantom),
          Effect.timeout(CONTAINER_STOP_TIMEOUT),
          Effect.tap((result) =>
            Effect.logInfo("Stopped ingestion container slot", {
              slotName,
              stopped: result.stopped,
              reason: result.reason,
            }),
          ),
          Effect.asVoid,
          Effect.tapCause((cause) =>
            Effect.logWarning("Failed to stop ingestion container slot after pass", {
              slotName,
              cause: Cause.pretty(cause),
            }),
          ),
          Effect.ignore,
        );

    const executeDuePass = (passInput: PassInput, checkDrain: () => Effect.Effect<boolean>) =>
      runDuePass(
        passInput,
        database,
        callHttpWorker,
        callContainer,
        stopContainer,
        saveHandoff,
        saveDiagnostics,
        saveTerminalCursor,
        loadPreviousCursorRecord,
        progressStoreForSource,
        checkpointStateStore,
        kernelUsageStore,
        autorecyclerOrgGeoStore,
        weberbrothersDetailCacheStore,
        yardDropGuardStore,
        loadUrgiisCensusSeeds,
        (source, state) => reportBetterStackStatus(source, state),
        checkDrain,
      );

    const passRunnerLive = IngestionPassRunner.make(
      Effect.gen(function* () {
        const state = yield* Cloudflare.DurableObjectState;
        const runtimeConfigLayer = yield* workerEnvConfigLayer;

        return Effect.gen(function* () {
          const runtimeContext = yield* RuntimeContext;

          const storage: OperatorPassStorage = {
            get: (key) =>
              state.storage.get(key).pipe(Effect.provideService(RuntimeContext, runtimeContext)),
            put: (key, value) =>
              state.storage
                .put(key, value)
                .pipe(Effect.provideService(RuntimeContext, runtimeContext)),
            getAlarm: () =>
              state.storage.getAlarm().pipe(Effect.provideService(RuntimeContext, runtimeContext)),
            setAlarm: (scheduledTime) =>
              state.storage
                .setAlarm(scheduledTime)
                .pipe(Effect.provideService(RuntimeContext, runtimeContext)),
          };

          const coordinator = yield* createOperatorPassCoordinator({
            storage,
            now: () => Clock.currentTimeMillis,
            runPass: (pass, shouldDrain) =>
              executeDuePass(
                {
                  day: pass.day,
                  republish: pass.republish,
                  ...(pass.sources !== undefined ? { requestedSources: pass.sources } : undefined),
                  ...(pass.maxSources !== undefined ? { maxSources: pass.maxSources } : undefined),
                },
                shouldDrain,
              ).pipe(
                Effect.provide(runtimeConfigLayer),
                Effect.tap((result) =>
                  Effect.logInfo("Daily ingestion operator pass completed", {
                    passId: pass.passId,
                    republish: pass.republish,
                    ...result,
                  }),
                ),
                Effect.map(summarizePassResult),
              ),
          });

          return {
            enqueue: (request: OperatorPassRequest) => coordinator.enqueue(request),
            getStatus: () => coordinator.getStatus(),
            getDrainState: () => coordinator.getDrainState(),
            setDrain: (ttlMs?: number) => coordinator.setDrain(ttlMs),
            clearDrain: () => coordinator.clearDrain(),
            alarm: () => coordinator.alarm(),
          };
        });
      }),
    );

    const passRunnerNamespace = yield* IngestionPassRunner.pipe(Effect.provide(passRunnerLive));

    const readDrainState = () =>
      passRunnerNamespace
        .getByName(OPERATOR_PASS_DO_NAME)
        .getDrainState()
        .pipe(
          Effect.provide(RuntimeContext.phantom),
          Effect.catchCause((cause) =>
            Effect.logWarning("Failed to read drain state from IngestionPassRunner DO", {
              cause: Cause.pretty(cause).slice(0, 300),
            }).pipe(Effect.as({ active: false, drainUntil: null } satisfies DrainStateSnapshot)),
          ),
        );

    const readActiveSources = (nowMs: number, primaryDays?: readonly IngestionSourceDay[]) =>
      Effect.gen(function* () {
        const today = utcDay(nowMs);

        const daysToCheck =
          primaryDays !== undefined ? [...primaryDays] : [...(yield* listSourceDays(today))];

        if (nowMs - Date.parse(today) < STALE_IN_FLIGHT_TAKEOVER_MS) {
          const yesterday = utcDay(nowMs - 86_400_000);
          daysToCheck.push(...(yield* listSourceDays(yesterday)));
        }

        return [...new Set(activeInFlightSources(daysToCheck, nowMs))];
      }).pipe(Effect.provide(database));

    const cronEnabled = globalThis.__ALCHEMY_RUNTIME__
      ? !isPreviewIngestionStage((yield* Stack).stage)
      : (yield* resolveIngestionStage.pipe(Effect.orDie)).cronEnabled;

    if (cronEnabled) {
      yield* Cloudflare.Workers.cron(passCron, ({ scheduledTime }) =>
        Effect.gen(function* () {
          const day = utcDay(Number(scheduledTime));
          const passStartedAtMs = yield* Clock.currentTimeMillis;

          const result = yield* runCronTickWithDrain({
            day,
            getDrainState: readDrainState,
            executePass: () =>
              executeDuePass(
                {
                  day,
                  maxSources: CRON_BATCH_LIMIT,
                  republish: false,
                },
                () => readDrainState().pipe(Effect.map((drain) => drain.active)),
              ),
          });

          yield* Effect.logInfo("Daily ingestion cron tick", result);

          yield* runCronStagingCleanup({
            currentDay: day,
            passStartedAtMs,
            hardPassTimeoutMs: HARD_PASS_TIMEOUT_MS,
            resumeDaysBySource: RESUME_DAYS,
            inspectCheckpoint: (checkpointDay, source) =>
              inspectProgressCheckpoint(handoffBucket, checkpointDay, source),
            archiveBucket: handoffBucket,
          }).pipe(Effect.provide(database));
        }).pipe(
          Effect.tapCause((cause) => {
            const pretty = Cause.pretty(cause);
            const day = utcDay(Number(scheduledTime));

            return Effect.logError("Daily ingestion cron tick failed", { cause: pretty }).pipe(
              Effect.andThen(
                emitOpsWebhook({
                  event: "ingestion.cron_failed",
                  key: day,
                  data: { day, error: pretty.slice(0, 500) },
                }),
              ),
            );
          }),
        ),
      );
    }

    return {
      fetch: Effect.gen(function* () {
        const req = yield* HttpServerRequest.HttpServerRequest;
        const url = new URL(req.originalUrl);

        if (req.method === "PUT" && url.pathname.startsWith("/internal/recordings/")) {
          const expectedSecret = yield* containerSecret;

          const uploadResponse = yield* handleRecordingUploadRequest({
            authorized: authorized(req.headers.authorization, expectedSecret),
            pathname: url.pathname,
            contentLengthHeader: req.headers["content-length"],
            stream: req.stream,
            bucket: handoffBucket,
          });

          if (uploadResponse.body !== undefined) {
            return yield* HttpServerResponse.json(uploadResponse.body, {
              status: uploadResponse.status,
              headers: { "cache-control": "private, no-store" },
            });
          }

          return HttpServerResponse.empty({
            status: uploadResponse.status,
            headers: { "cache-control": "private, no-store" },
          });
        }

        const expected = yield* operatorKey;

        if (!authorized(req.headers.authorization, expected))
          return HttpServerResponse.empty({ status: 401 });

        const nowMs = yield* Clock.currentTimeMillis;

        if (req.method === "GET" && url.pathname === "/status") {
          const dayParam = url.searchParams.get("day");

          const day = dayParam
            ? yield* Schema.decodeUnknownEffect(IngestionDay)(dayParam)
            : utcDay(nowMs);

          const rawEnabled = yield* enabledSourcesEnv;
          const enabled = parseEnabledSources(Option.getOrUndefined(rawEnabled));

          const { days, paused, lastPublishedAt, resumableSources } = yield* Effect.gen(
            function* () {
              const days = yield* listSourceDays(day);
              const paused = yield* readPausedSources(nowMs);
              const lastPublishedAt = yield* listSourceLastPublishedAt();
              const resumableSources = yield* listResumableSources(day, RESUME_DAYS);

              return { days, paused, lastPublishedAt, resumableSources };
            },
          ).pipe(Effect.provide(database));

          const operatorPasses = yield* passRunnerNamespace
            .getByName(OPERATOR_PASS_DO_NAME)
            .getStatus()
            .pipe(
              Effect.provide(RuntimeContext.phantom),
              Effect.catchCause((cause) =>
                Effect.logWarning("Failed to read operator pass status from Durable Object", {
                  cause: Cause.pretty(cause).slice(0, 300),
                }).pipe(Effect.as(null)),
              ),
            );

          const activeSources = yield* readActiveSources(
            nowMs,
            day === utcDay(nowMs) ? days : undefined,
          );

          return yield* HttpServerResponse.json(
            buildIngestionStatusPayload({
              day,
              enabled,
              paused,
              days,
              nowMs,
              lastPublishedAt,
              resumableSources,
              operatorPasses,
              activeSources,
            }),
          );
        }

        if ((req.method === "POST" || req.method === "DELETE") && url.pathname === "/drain") {
          let requestBody: typeof DrainRequest.Type = {};

          if (req.method === "POST") {
            const rawText = yield* req.text;

            if (rawText.trim().length > 0) {
              const decoded = yield* Schema.decodeUnknownEffect(DrainRequestFromJson)(rawText).pipe(
                Effect.result,
              );

              if (Result.isFailure(decoded)) {
                return yield* HttpServerResponse.json(
                  { error: "Invalid drain request payload." },
                  { status: 400, headers: { "cache-control": "private, no-store" } },
                );
              }

              requestBody = decoded.success;
            }
          }

          const passRunnerStub = passRunnerNamespace.getByName(OPERATOR_PASS_DO_NAME);

          const response = yield* handleDrainRequest(req.method, requestBody, {
            setDrain: (ttlMs) =>
              passRunnerStub.setDrain(ttlMs).pipe(Effect.provide(RuntimeContext.phantom)),
            clearDrain: () =>
              passRunnerStub.clearDrain().pipe(Effect.provide(RuntimeContext.phantom)),
            getActiveSources: () => readActiveSources(nowMs),
          });

          return yield* HttpServerResponse.json(response.body, {
            status: response.status,
            headers: { "cache-control": "private, no-store" },
          });
        }

        if (req.method === "GET" && url.pathname.startsWith("/handoff/")) {
          const parsed = parseHandoffPath(url.pathname);

          if (!parsed) return HttpServerResponse.empty({ status: 404 });

          const body = yield* readHandoffSnapshot(handoffBucket, parsed.day, parsed.source);

          if (body === null) return HttpServerResponse.empty({ status: 404 });

          return HttpServerResponse.text(body, {
            contentType: "application/json",
            headers: { "cache-control": "private, no-store" },
          });
        }

        if (req.method === "GET" && url.pathname.startsWith("/diagnostics/")) {
          const parsed = parseDiagnosticsPath(url.pathname);

          if (!parsed) return HttpServerResponse.empty({ status: 404 });

          const body = yield* readRunDiagnostics(
            handoffBucket,
            parsed.day,
            parsed.source,
            parsed.runId,
          );

          if (body === null) return HttpServerResponse.empty({ status: 404 });

          return HttpServerResponse.text(body, {
            contentType: "application/json",
            headers: { "cache-control": "private, no-store" },
          });
        }

        if (req.method === "POST" && url.pathname === "/run") {
          const rawBody = yield* req.json;

          const decoded = yield* Schema.decodeUnknownEffect(RunRequest)(rawBody).pipe(
            Effect.result,
          );

          if (Result.isFailure(decoded)) {
            return yield* HttpServerResponse.json(
              { error: "Invalid run request payload." },
              { status: 400, headers: { "cache-control": "private, no-store" } },
            );
          }

          const secret = yield* containerSecret;
          const rawEnabled = yield* enabledSourcesEnv;

          const response = yield* handleOperatorRunRequest(decoded.success, utcDay(nowMs), {
            isConfigured: Option.isSome(secret),
            enabledSources: parseEnabledSources(Option.getOrUndefined(rawEnabled)),
            enqueue: (request) =>
              passRunnerNamespace
                .getByName(OPERATOR_PASS_DO_NAME)
                .enqueue(request)
                .pipe(Effect.provide(RuntimeContext.phantom)),
          });

          return yield* HttpServerResponse.json(response.body, {
            status: response.status,
            headers: { "cache-control": "private, no-store" },
          });
        }

        return HttpServerResponse.empty({ status: 404 });
      }).pipe(
        Effect.catch(() =>
          Effect.succeed(
            HttpServerResponse.empty({
              status: 500,
              headers: { "cache-control": "private, no-store" },
            }),
          ),
        ),
      ),
    };
  }).pipe(Effect.provide(Cloudflare.Workers.CronEventSourceLive)),
);
