import { createHash, timingSafeEqual } from "node:crypto";
import { RuntimeContext, Stack } from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import { reifyBoundConfigProvider } from "alchemy/Runtime";
import type { EnginePhotoMirror } from "@junkyard-index/crawlers/engine/photo-mirror";
import type { FetchLike } from "@junkyard-index/crawlers/engine/transport";
import { CONTAINER_CHUNK_TIMEOUT_MS } from "@junkyard-index/inventory/chunk-limits";
import { IngestionSource } from "@junkyard-index/inventory/source";
import {
  Cause,
  Clock,
  Config,
  ConfigProvider,
  Duration,
  Effect,
  Layer,
  Match,
  Option,
  Predicate,
  Redacted,
  Result,
  Schema,
  flow,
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
  activeAutonomousSources,
  canStartAutonomousRunner,
  filterLegacyEnabledSources,
  parseAutonomousSources,
  sanitizeAutonomousStatusSnapshot,
  sourceOfRunnerKey,
  tenantOfRunnerKey,
  tenantYardCodes,
  type AutonomousRunnerKey,
  type AutonomousRunnerState,
  type CoordinatorSnapshot,
  type UrgiisTenantCode,
} from "./ingestion/autonomous-coordinator.ts";
import {
  AutonomousConfigurationError,
  createAutonomousDoRuntime,
  decodeAutonomousCallback,
  DO_META_KEY,
  DO_RUNNER_PREFIX,
  handleAutonomousStorageProxy,
  loadAutonomousStartContext,
  onPh,
  parseAutonomousCallbackPath,
  publishAutonomousManifest,
  queryAutonomousCommittedRunIds,
  triggerDueAutonomousRunners,
  type AutonomousDoStorage,
  type PersistedDoMeta,
  type StreamingAutonomousBucket,
} from "./ingestion/autonomous-do.ts";
import {
  type AttemptFailureEvent,
  type AutorecyclerOrgGeoLedgerStore,
  type CheckpointStateStore,
  type KernelUsageLedgerStore,
  runSourceDailyIngestion,
  type ProgressCheckpointStore,
  type TerminalSourceFailure,
  type WeberbrothersDetailCacheStore,
  type YardDropGuardStore,
  type YardContactNotice,
  type YardDropPreservedAlert,
} from "./ingestion/census-driver.ts";
import { handleIngestionSmokeRequest } from "./ingestion/smoke-check.ts";
import { checkAndReportSystemicOutage } from "./ingestion/systemic-outage.ts";
import { emitOpsWebhook, sendOpsWebhook } from "./telemetry/ops-webhook.ts";
import {
  containerChunkRunner,
  httpChunkRunner,
  type ChunkRunnerSendResult,
} from "./ingestion/container-client.ts";
import { resolveUrgiisKeptYards, wrapUrgiisChunkRunner } from "./ingestion/urgiis-kept-yards.ts";
import {
  AutonomousContainerBasic,
  containerSecretHeader,
  IngestionContainerRunner,
} from "./ingestion/container-do.ts";
import {
  buildHttpRunnerChunkRequest,
  buildHttpRunnerEngineFetchRequest,
  IngestionHttpRunner,
} from "./ingestion/http-runner-worker.ts";
import { type AskSaveWorker, saveBesideDatabase } from "./ingestion/remote-save.ts";
import { reportMisplacedSave } from "./ingestion/misplaced-save.ts";
import { CrawlSaves } from "./ingestion/save-worker.ts";
import type { SaveSourceCensus } from "./publication/source.ts";
import {
  loadEnginePriorRunSnapshot,
  PriorRunSnapshotLoadError,
  streamEnginePriorRunSnapshotToR2,
} from "./ingestion/engine-prior-run.ts";
import {
  extractRawPathname,
  handleEnginePartsProxyRequest,
} from "./ingestion/engine-parts-proxy.ts";
import {
  CONTAINER_WARMUP_TIMEOUT_MS,
  DEFAULT_PHOTO_APP_ORIGIN,
  createContainerUnifiedEngineChunkRunner,
  createEngineTransportRegistry,
  createHostEnginePhotoMirror,
  createRemoteEngineFetchAdapter,
  createUnifiedEngineChunkRunner,
  getUnifiedEngineSource,
  isUnifiedEngineContainerLiveSource,
  validateHostEnginePhotoMirrorConfig,
  type RemoteEngineFetchSendResult,
  type ValidatedHostEnginePhotoMirrorConfig,
} from "./ingestion/engine-runner.ts";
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
import { reportUnreadYards } from "./ingestion/unread-yards.ts";
import { reportYardContacts } from "./ingestion/yard-contacts.ts";
import {
  canRetryUrgiisTenantFromDiagnostics,
  mergeUrgiisSingleTenantTerminalCursor,
  scheduleUrgiisYardRetries as scheduleUrgiisYardRetriesInBucket,
} from "./ingestion/urgiis-yard-retry.ts";
import {
  createOperatorPassCoordinator,
  summarizePassResult,
  UrgiisTenantCodeSchema,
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
  canClaimSharedOriginGroup,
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

type RpcOf<T> = {
  readonly [K in keyof T]: T[K] extends (...args: infer P) => Effect.Effect<infer R>
    ? (...args: P) => Effect.Effect<R, never, RuntimeContext>
    : never;
};

interface AutonomousCoordinatorRpc
  extends
    Cloudflare.DurableObjectShape,
    RpcOf<Omit<ReturnType<typeof createAutonomousDoRuntime>, "publishResult" | "alarm">> {}

class AutonomousCoordinatorDO extends Cloudflare.DurableObject<
  AutonomousCoordinatorDO,
  AutonomousCoordinatorRpc
>()("AutonomousCoordinatorDO") {}

export { HANDOFF_SNAPSHOTS_LIFECYCLE_RULES };

const passCron = "*/5 4-23 * * *";
const CRON_BATCH_LIMIT = 24;
const CONTAINER_CONCURRENCY = 2;
const HTTP_WORKER_CONCURRENCY = 6;
export const SOFT_PASS_DEADLINE_MS = 7 * 60 * 1000;

export { CONTAINER_CHUNK_TIMEOUT_MS };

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
const CONTAINER_WARMUP_TIMEOUT = Duration.millis(CONTAINER_WARMUP_TIMEOUT_MS);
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

/**
 * Explicit opt-out list for sources whose checkpoints MUST NOT carry over
 * across UTC midnight. Every other source defaults to 1-day carryover
 * (`DEFAULT_RESUME_DAYS = 1`), bounded to at most 24 hours from crawl start in
 * `census-driver.ts` (plus tighter per-connector lifetimes where configured).
 */
export const UTC_MIDNIGHT_CARRYOVER_OPT_OUTS: Readonly<Partial<Record<IngestionSource, string>>> = {
  clearsalvage:
    "Legacy connector enforces a 1-hour census limit (CLEARSALVAGE_MAX_ELAPSED_MS), which always expires across the 4-hour midnight cron pause (*/5 4-23 * * *).",
  vanderhaags:
    "Legacy connector binds daily reverification to a single UTC calendar day (Math.floor(startedAt / VANDERHAAGS_DAY_MS)) and deterministically throws if resumed after 00:00Z.",
  yard_os: "Push-based direct feed (not a chunked crawler); no crawl checkpoints.",
};

/** Sources whose census deadline spans more than one UTC midnight rollover.
 * URG's cold census has three days (`URGIIS_RUN_DAYS`). */
const MULTI_DAY_RESUME_DAYS: Readonly<Partial<Record<IngestionSource, number>>> = {
  urgiis: 2,
};

const DEFAULT_RESUME_DAYS = 1;

export function resumeDaysForSource(source: IngestionSource): number {
  if (UTC_MIDNIGHT_CARRYOVER_OPT_OUTS[source] !== undefined) return 0;

  return MULTI_DAY_RESUME_DAYS[source] ?? DEFAULT_RESUME_DAYS;
}

/** Per-source UTC midnight checkpoint carryover windows (in days). Derived from
 * `IngestionSource.literals` minus `UTC_MIDNIGHT_CARRYOVER_OPT_OUTS` so every
 * new multi-chunk source automatically gets 1-day carryover without maintaining
 * a growing allowlist. */
export const RESUME_DAYS: Readonly<Partial<Record<IngestionSource, number>>> = Object.fromEntries(
  IngestionSource.literals.flatMap((source) => {
    const days = resumeDaysForSource(source);

    return days > 0 ? [[source, days] as const] : [];
  }),
);

const operatorKey = Config.option(Config.Redacted("INGESTION_OPERATOR_KEY"));
const containerUrl = Config.option(Config.NonEmptyString("INGESTION_CONTAINER_URL"));
const workerUrlEnv = Config.option(Config.NonEmptyString("INGESTION_WORKER_URL"));
const containerSecret = Config.option(Config.Redacted("INGESTION_CONTAINER_SECRET"));
const enabledSourcesEnv = Config.option(Config.String("INGESTION_ENABLED_SOURCES"));
const autonomousSourcesEnv = Config.option(Config.String("AUTONOMOUS_CONTAINER_SOURCES"));
const recordingSourcesEnv = Config.option(Config.String("INGESTION_RECORDING_SOURCES"));
const betterStackProvidersEnv = Config.option(Config.Redacted("BETTERSTACK_PROVIDERS"));
const betterStackApiTokenEnv = Config.option(Config.Redacted("BETTERSTACK_API_TOKEN"));
const betterStackStatusPageIdEnv = Config.option(Config.String("BETTERSTACK_STATUS_PAGE_ID"));
const opsWebhookUrlEnv = Config.option(Config.Redacted("JUNKYARD_OPS_WEBHOOK_URL"));
const opsWebhookSecretEnv = Config.option(Config.Redacted("JUNKYARD_OPS_WEBHOOK_SECRET"));
const appUrlEnv = Config.option(Config.NonEmptyString("NEXT_PUBLIC_APP_URL"));
const donorMirrorUrlEnv = Config.option(Config.NonEmptyString("DONOR_PHOTO_MIRROR_URL"));
const donorMirrorTokenEnv = Config.option(Config.Redacted("DONOR_PHOTO_MIRROR_TOKEN"));
const parallelOracleKeyEnv = Config.option(Config.Redacted("PARALLEL_ORACLE_KEY"));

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

function validateUrgiisTenantScope(body: {
  readonly sources?: readonly IngestionSource[] | undefined;
  readonly runners?: readonly string[] | undefined;
  readonly republish?: boolean | undefined;
  readonly urgiisTenantCode?: UrgiisTenantCode | undefined;
}): string | null {
  if (body.urgiisTenantCode === undefined) return null;

  if (body.republish !== true) return "urgiisTenantCode requires republish: true.";

  if (body.runners !== undefined) return "urgiisTenantCode cannot be combined with runners.";

  if (body.sources?.length !== 1 || body.sources[0] !== "urgiis") {
    return 'urgiisTenantCode requires sources: ["urgiis"].';
  }

  return null;
}

export const RunRequest = Schema.Struct({
  day: Schema.optionalKey(IngestionDay),
  sources: Schema.optionalKey(Schema.Array(IngestionSource)),
  runners: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  maxSources: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 94 }))),
  republish: Schema.optionalKey(Schema.Boolean),
  urgiisTenantCode: Schema.optionalKey(UrgiisTenantCodeSchema),
}).check(Schema.makeFilter((body) => validateUrgiisTenantScope(body) ?? true));

const decodeRunRequestStrict = Schema.decodeUnknownResult(RunRequest, {
  onExcessProperty: "error",
});

const isStringValue = Schema.is(Schema.String);
const isUnexpectedKeyIssue = Predicate.isTagged("UnexpectedKey");
const isInvalidValueIssue = Predicate.isTagged("InvalidValue");

function formatRunRequestIssue(issue: Schema.SchemaError["issue"]): string | null {
  return Match.value(issue).pipe(
    Match.tag("Composite", (composite) => {
      for (const child of composite.issues) {
        const formatted = formatRunRequestIssue(child);

        if (formatted !== null) return formatted;
      }

      return null;
    }),
    Match.tag("Pointer", (pointer) => {
      const firstKey = pointer.path[0];
      const keyLabel = firstKey !== undefined ? String(firstKey) : "";

      if (isUnexpectedKeyIssue(pointer.issue)) {
        return `Unknown property "${keyLabel}" in run request payload.`;
      }

      if (firstKey === "urgiisTenantCode") {
        return "Invalid urgiisTenantCode: expected a known URG tenant code.";
      }

      return `Invalid property "${keyLabel}" in run request payload.`;
    }),
    Match.tag("Filter", (filter) =>
      isInvalidValueIssue(filter.issue) && isStringValue(filter.issue.annotations?.message)
        ? filter.issue.annotations.message
        : null,
    ),
    Match.orElse(() => null),
  );
}

export const decodeRunRequest = flow(
  decodeRunRequestStrict,
  Result.mapError((err) => formatRunRequestIssue(err.issue) ?? "Invalid run request payload."),
);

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

    const scopeError = validateUrgiisTenantScope(body);

    if (scopeError !== null) {
      return yield* Effect.fail(scopeError);
    }

    const republish = body.republish ?? false;

    if (republish && (body.sources === undefined || body.sources.length === 0)) {
      return yield* Effect.fail("Republish requests require an explicit non-empty sources array.");
    }

    let passInput: PassInput = { day: currentDay, republish };

    if (body.sources !== undefined) passInput = { ...passInput, requestedSources: body.sources };

    if (body.maxSources !== undefined) passInput = { ...passInput, maxSources: body.maxSources };

    if (body.urgiisTenantCode !== undefined)
      passInput = { ...passInput, urgiisTenantCode: body.urgiisTenantCode };

    return passInput;
  });
}

export interface OperatorRunDispatch<E = never> {
  readonly isConfigured: boolean;
  readonly enabledSources: readonly IngestionSource[];
  readonly enqueue: (request: OperatorPassRequest) => Effect.Effect<EnqueueOperatorPassResult>;
  readonly isSourcePublishedToday?: (
    source: IngestionSource,
    day: typeof IngestionDay.Type,
  ) => Effect.Effect<boolean, E>;
}

export interface OperatorRunHttpResponse {
  readonly status: 200 | 202 | 400 | 403 | 409 | 429;
  readonly body: unknown;
}

export function handleOperatorRunRequest<E = never>(
  body: typeof RunRequest.Type,
  currentDay: typeof IngestionDay.Type,
  dispatch: OperatorRunDispatch<E>,
): Effect.Effect<OperatorRunHttpResponse, E> {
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

    if (planned.urgiisTenantCode !== undefined) {
      const publishedToday =
        dispatch.isSourcePublishedToday !== undefined
          ? yield* dispatch.isSourcePublishedToday("urgiis", planned.day)
          : false;

      if (!publishedToday) {
        return {
          status: 409 as const,
          body: {
            error: `Single-yard URG republish for "${planned.urgiisTenantCode}" requires today's (${planned.day}) full urgiis crawl to have published first.`,
          },
        };
      }
    }

    const request: OperatorPassRequest = {
      day: planned.day,
      republish: planned.republish ?? false,
      ...(planned.requestedSources !== undefined ? { sources: selected } : undefined),
      ...(planned.maxSources !== undefined ? { maxSources: planned.maxSources } : undefined),
      ...(planned.urgiisTenantCode !== undefined
        ? { urgiisTenantCode: planned.urgiisTenantCode }
        : undefined),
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
        ...(enqueued.pass.urgiisTenantCode !== undefined
          ? { urgiisTenantCode: enqueued.pass.urgiisTenantCode }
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
  checkpointScope?: string,
): ProgressCheckpointStore {
  const baseStore: ProgressCheckpointStore = {
    load: (day, checkpointSource) =>
      readProgressCheckpoint(handoffBucket, day, checkpointSource, checkpointScope),
    save: (checkpoint) =>
      storeProgressCheckpoint(handoffBucket, checkpoint, undefined, checkpointScope).pipe(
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
      clearProgressCheckpoint(handoffBucket, day, checkpointSource, {
        ...options,
        ...(checkpointScope !== undefined ? { checkpointScope } : undefined),
      }).pipe(Effect.ignore),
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
  readonly autonomous?: CoordinatorSnapshot | null;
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

  const activeSources = [
    ...new Set([
      ...(params.activeSources ?? activeInFlightSources(params.days, params.nowMs)),
      ...activeAutonomousSources(params.autonomous ?? null),
    ]),
  ];

  const drainUntil =
    Math.max(params.operatorPasses?.drainUntil ?? 0, params.autonomous?.drainUntil ?? 0) || null;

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
    autonomous: sanitizeAutonomousStatusSnapshot(params.autonomous ?? null),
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
  readonly urgiisTenantCode?: UrgiisTenantCode;
}

export function buildOperatorPassInput(pass: {
  readonly day: typeof IngestionDay.Type;
  readonly republish: boolean;
  readonly sources?: readonly IngestionSource[];
  readonly maxSources?: number;
  readonly urgiisTenantCode?: UrgiisTenantCode;
  readonly urgiisRetry?: { readonly tenantCode: UrgiisTenantCode };
}): PassInput {
  const urgiisTenantCode = pass.urgiisTenantCode ?? pass.urgiisRetry?.tenantCode;

  return {
    day: pass.day,
    republish: pass.republish,
    ...(pass.sources !== undefined ? { requestedSources: pass.sources } : undefined),
    ...(pass.maxSources !== undefined ? { maxSources: pass.maxSources } : undefined),
    ...(urgiisTenantCode !== undefined ? { urgiisTenantCode } : undefined),
  };
}

const emitYardDropPreservedWebhook = (alert: YardDropPreservedAlert) =>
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
  });

const emitYardContactsWebhook = (bucket: HandoffBucket) => (notice: YardContactNotice) =>
  reportYardContacts({ ...notice, bucket, send: sendOpsWebhook });

const emitTerminalSourceFailureWebhook = (failure: TerminalSourceFailure) =>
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
  });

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
  saveDiagnostics: (
    diagnostics: RunDiagnostics,
    options?: { readonly updateLatest?: boolean },
  ) => Effect.Effect<void>,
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
    readonly readAutonomousActiveToday?: (
      day: typeof IngestionDay.Type,
    ) => Effect.Effect<readonly AutonomousRunnerKey[]>;
    readonly onAttemptFailure?: (failure: AttemptFailureEvent) => Effect.Effect<void>;
    /** After a source published: tells Back Office about yards it did not read. */
    readonly reportQuietYards?: (
      source: IngestionSource,
      day: typeof IngestionDay.Type,
      runId: string,
      skipYards?: ReadonlySet<string>,
    ) => Effect.Effect<void>;
    /** After the main URG pass publishes: queues same-day hourly per-yard retries
     * and returns the yard codes held back from immediate unread reporting. */
    readonly scheduleUrgiisYardRetries?: (
      day: typeof IngestionDay.Type,
      runId: string,
      nowMs: number,
    ) => Effect.Effect<ReadonlySet<string>>;
    readonly mergeSingleTenantTerminalCursor?: (
      tenantCode: UrgiisTenantCode,
      day: typeof IngestionDay.Type,
      record: TerminalCursorRecord,
    ) => Effect.Effect<boolean>;
    readonly progressStoreForScope?: (
      source: IngestionSource,
      checkpointScope: string,
    ) => ProgressCheckpointStore;
    readonly engineBucket?: HandoffBucket;
    readonly callContainerEngineFetch?: (
      slotName: string,
      body: string,
      authorization: string,
    ) => Effect.Effect<RemoteEngineFetchSendResult>;
    readonly callContainerEngineChunk?: (
      slotName: string,
      body: string,
      authorization: string,
    ) => Effect.Effect<ChunkRunnerSendResult>;
    readonly isContainerUnifiedEngineSource?: (source: IngestionSource) => boolean;
    readonly callContainerHealth?: (slotName: string) => Effect.Effect<RemoteEngineFetchSendResult>;
    readonly engineSleep?: (ms: number) => Effect.Effect<void>;
    readonly callHttpWorkerEngineFetch?: (
      body: string,
      authorization: string,
    ) => Effect.Effect<RemoteEngineFetchSendResult>;
    readonly photoMirror?: EnginePhotoMirror;
    readonly photoMirrorFetch?: FetchLike;
    /** Where a save runs. */
    readonly saveCensus: SaveSourceCensus;
  },
) {
  const baseUrl = yield* containerUrl;
  const resolvedWorkerUrl = yield* workerUrlEnv;
  const secret = yield* containerSecret;
  const configuredAppUrl = yield* appUrlEnv;
  const configuredDonorMirrorUrl = yield* donorMirrorUrlEnv;
  const configuredDonorMirrorToken = optionalNonEmptyRedacted(yield* donorMirrorTokenEnv);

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

  const emptyAutoActive: readonly AutonomousRunnerKey[] = [];

  const activeAutonomousToday = options?.readAutonomousActiveToday
    ? yield* options
        .readAutonomousActiveToday(params.day)
        .pipe(Effect.catchCause(() => Effect.succeed(emptyAutoActive)))
    : emptyAutoActive;

  const due = dueSources({
    days,
    enabledSources: filterLegacyEnabledSources(
      enabled,
      autonomousRunners,
      activeAutonomousToday,
      days,
    ),
    pausedSources: paused,
    nowMs,
    lastPublishedAt,
    resumableSources,
    largeSources: LARGE_SOURCES,
    republish,
    requirePublished: params.urgiisTenantCode !== undefined,
  });

  // Partition large container sources onto dedicated slots (`pool-large-1`,
  // `pool-large-2`), small container sources onto `pool-0..pool-1` (bounded by
  // CONTAINER_CONCURRENCY = 2, keeping total active crawl containers <= 4 plus
  // the dedicated `smoke` slot within MAX_INSTANCES = 7), large pure-HTTP
  // sources onto `http-large-1..2`, and small pure-HTTP sources onto
  // `http-0..http-5`. Each container slot stops immediately when its lane
  // finishes so idle containers never bill.
  const useExternalContainerUrl = Option.isSome(baseUrl);

  const isContainerUnifiedSource =
    options?.isContainerUnifiedEngineSource ?? isUnifiedEngineContainerLiveSource;

  const { heldLargeSources, heldLargeOutcomes, executionLanes } = planPassExecution({
    day: params.day,
    due,
    days,
    nowMs,
    explicitRequest: params.requestedSources !== undefined,
    maxSources: params.maxSources,
    isHttpSource: (source) =>
      !useExternalContainerUrl && !isContainerUnifiedSource(source) && isWorkerHttpSource(source),
  });

  const withPublishLock = createPassPublishLock();
  const runSource = options?.runSource ?? runSourceDailyIngestion;

  let validatedPhotoMirrorConfig: ValidatedHostEnginePhotoMirrorConfig | undefined;

  if (options?.photoMirror === undefined) {
    const photoMirrorValidation = validateHostEnginePhotoMirrorConfig({
      mirrorUrl: Option.getOrUndefined(configuredDonorMirrorUrl),
      mirrorToken: configuredDonorMirrorToken,
      appOrigin: Option.getOrUndefined(configuredAppUrl),
    });

    if (photoMirrorValidation.status === "configured") {
      validatedPhotoMirrorConfig = photoMirrorValidation.config;
    } else if (photoMirrorValidation.status === "invalid") {
      yield* Effect.logWarning(
        `Photo mirror configuration is invalid; continuing crawl pass without photo mirroring: ${photoMirrorValidation.message}`,
        {
          day: params.day,
          hasMirrorUrl: Option.isSome(configuredDonorMirrorUrl),
          hasAppUrl: Option.isSome(configuredAppUrl),
        },
      );
    }
  }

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

                const singleUrgTenant = source === "urgiis" ? params.urgiisTenantCode : undefined;

                const baseRunId = slotName.startsWith("pool-large-")
                  ? `cf-${source}-${params.day}-${currentMs}-${slotName}`
                  : `cf-${source}-${params.day}-${currentMs}`;

                const runId =
                  singleUrgTenant !== undefined
                    ? `${baseRunId}-retry-${singleUrgTenant}`
                    : baseRunId;

                const engineSource = getUnifiedEngineSource(source);
                const engineBucket = options?.engineBucket;
                const callHttpEngineFetch = options?.callHttpWorkerEngineFetch;
                const callContainerFetch = options?.callContainerEngineFetch;
                const callContainerEngineChunk = options?.callContainerEngineChunk;
                const callContainerWarmHealth = options?.callContainerHealth;
                const useUnifiedEngine = engineSource !== null && engineBucket !== undefined;

                const useContainerUnifiedEngine =
                  !useUnifiedEngine &&
                  engineBucket !== undefined &&
                  isContainerUnifiedSource(source);

                const usesAnyUnifiedEngine = useUnifiedEngine || useContainerUnifiedEngine;

                const sendExternalEngineChunk = (
                  externalBaseUrl: string,
                  body: string,
                ): Effect.Effect<ChunkRunnerSendResult> =>
                  Effect.tryPromise({
                    try: async () => {
                      const res = await fetch(
                        `${externalBaseUrl.replace(/\/+$/u, "")}/engine/chunk`,
                        {
                          method: "POST",
                          headers: {
                            "content-type": "application/json",
                            authorization: containerSecretHeader(secret.value),
                          },
                          body,
                        },
                      );

                      return { status: res.status, text: await res.text() };
                    },
                    catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
                  }).pipe(
                    Effect.catch((message) =>
                      Effect.succeed({
                        status: 503,
                        text: `External container engine chunk request failed: ${message}`,
                      }),
                    ),
                  );

                const sendExternalHealth = (
                  externalBaseUrl: string,
                ): Effect.Effect<RemoteEngineFetchSendResult> =>
                  Effect.tryPromise({
                    try: async () => {
                      const res = await fetch(`${externalBaseUrl.replace(/\/+$/u, "")}/health`, {
                        method: "GET",
                      });

                      return { status: res.status, text: await res.text() };
                    },
                    catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
                  }).pipe(
                    Effect.catch((message) =>
                      Effect.succeed({
                        status: 503,
                        text: `External engine health check failed: ${message}`,
                      }),
                    ),
                  );

                const sendExternalEngineFetch = (
                  externalBaseUrl: string,
                  body: string,
                ): Effect.Effect<RemoteEngineFetchSendResult> =>
                  Effect.tryPromise({
                    try: async () => {
                      const res = await fetch(
                        `${externalBaseUrl.replace(/\/+$/u, "")}/engine/fetch`,
                        {
                          method: "POST",
                          headers: {
                            "content-type": "application/json",
                            authorization: containerSecretHeader(secret.value),
                          },
                          body,
                        },
                      );

                      return { status: res.status, text: await res.text() };
                    },
                    catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
                  }).pipe(
                    Effect.catch((message) =>
                      Effect.succeed({
                        status: 503,
                        text: `External engine fetch request failed: ${message}`,
                      }),
                    ),
                  );

                const runner = useUnifiedEngine
                  ? (() => {
                      const httpAdapter = Option.isSome(baseUrl)
                        ? createRemoteEngineFetchAdapter("http", (body) =>
                            sendExternalEngineFetch(baseUrl.value, body),
                          )
                        : callHttpEngineFetch !== undefined
                          ? createRemoteEngineFetchAdapter("http", (body) =>
                              callHttpEngineFetch(body, containerSecretHeader(secret.value)),
                            )
                          : undefined;

                      const proxyAdapter = Option.isSome(baseUrl)
                        ? createRemoteEngineFetchAdapter("proxy", (body) =>
                            sendExternalEngineFetch(baseUrl.value, body),
                          )
                        : callContainerFetch !== undefined
                          ? createRemoteEngineFetchAdapter("proxy", (body) => {
                              usedContainer = true;

                              return callContainerFetch(
                                slotName,
                                body,
                                containerSecretHeader(secret.value),
                              );
                            })
                          : undefined;

                      const transports = createEngineTransportRegistry({
                        ...(httpAdapter !== undefined ? { httpAdapter } : undefined),
                        ...(proxyAdapter !== undefined ? { proxyAdapter } : undefined),
                      });

                      const warmContainer =
                        engineSource.transport === "proxy"
                          ? Option.isSome(baseUrl)
                            ? () => sendExternalHealth(baseUrl.value)
                            : callContainerWarmHealth !== undefined
                              ? () => {
                                  usedContainer = true;

                                  return callContainerWarmHealth(slotName);
                                }
                              : undefined
                          : undefined;

                      const downloadTransport =
                        engineSource.transport === "proxy" ? proxyAdapter : httpAdapter;

                      const photoMirror =
                        options?.photoMirror ??
                        (validatedPhotoMirrorConfig !== undefined
                          ? createHostEnginePhotoMirror({
                              ...validatedPhotoMirrorConfig,
                              ...(downloadTransport !== undefined
                                ? { downloadTransport }
                                : undefined),
                              fetchImpl: options?.photoMirrorFetch,
                            })
                          : undefined);

                      return createUnifiedEngineChunkRunner({
                        registered: engineSource,
                        bucket: engineBucket,
                        transports,
                        maxCarryoverDays: resumeDaysForSource(source),
                        ...(photoMirror !== undefined ? { photoMirror } : undefined),
                        ...(warmContainer !== undefined ? { warmContainer } : undefined),
                        ...(options?.engineSleep !== undefined
                          ? { sleep: options.engineSleep }
                          : undefined),
                        loadPriorRun: () =>
                          loadEnginePriorRunSnapshot(source).pipe(
                            Effect.provide(database),
                            Effect.mapError((err) =>
                              err instanceof PriorRunSnapshotLoadError
                                ? { message: err.message, transient: err.transient }
                                : {
                                    message: `Failed to connect to Postgres for ${source} prior snapshot: ${String(err)}`,
                                    transient: true,
                                  },
                            ),
                          ),
                      });
                    })()
                  : useContainerUnifiedEngine
                    ? createContainerUnifiedEngineChunkRunner({
                        source,
                        maxCarryoverDays: resumeDaysForSource(source),
                        ...(Option.isSome(resolvedWorkerUrl)
                          ? { workerUrl: resolvedWorkerUrl.value }
                          : undefined),
                        exportPriorSnapshot: (key) =>
                          streamEnginePriorRunSnapshotToR2(source, engineBucket, key).pipe(
                            Effect.provide(database),
                            Effect.mapError((err) =>
                              err instanceof PriorRunSnapshotLoadError
                                ? { message: err.message, transient: err.transient }
                                : {
                                    message: `Failed to stream Postgres prior snapshot for ${source}: ${String(err)}`,
                                    transient: true,
                                  },
                            ),
                          ),
                        sendEngineChunk: (body) =>
                          Option.isSome(baseUrl)
                            ? sendExternalEngineChunk(baseUrl.value, body)
                            : (() => {
                                usedContainer = true;
                                const auth = containerSecretHeader(secret.value);

                                return callContainerEngineChunk !== undefined
                                  ? callContainerEngineChunk(slotName, body, auth)
                                  : callContainer(slotName, body, auth);
                              })(),
                      })
                    : (() => {
                        const baseRunner = Option.isSome(baseUrl)
                          ? httpChunkRunner(baseUrl.value, secret.value)
                          : isWorkerHttpSource(source)
                            ? containerChunkRunner((body) =>
                                callHttpWorker(body, containerSecretHeader(secret.value)),
                              )
                            : containerChunkRunner((body) => {
                                usedContainer = true;

                                return callContainer(
                                  slotName,
                                  body,
                                  containerSecretHeader(secret.value),
                                );
                              });

                        return source === "urgiis"
                          ? wrapUrgiisChunkRunner(baseRunner, (specs) =>
                              resolveUrgiisKeptYards(specs).pipe(Effect.provide(database)),
                            )
                          : baseRunner;
                      })();

                const scopedProgressStore =
                  singleUrgTenant !== undefined && options?.progressStoreForScope
                    ? options.progressStoreForScope(source, `urgiis:${singleUrgTenant}`)
                    : progressStoreForSource(source);

                const mergeSingleTenantCursor = options?.mergeSingleTenantTerminalCursor;

                const runParams: Parameters<typeof runSourceDailyIngestion>[0] = {
                  source,
                  day: params.day,
                  runId,
                  runner,
                  deadlineMs: passDeadlineMs,
                  hardDeadlineMs: hardPassDeadlineMs,
                  republish,
                  progressStore: scopedProgressStore,
                  checkpointStateStore,
                  kernelUsageStore,
                  autorecyclerOrgGeoStore,
                  weberbrothersDetailCacheStore,
                  yardDropGuardStore,
                  loadUrgiisCensusSeeds,
                  ...(singleUrgTenant !== undefined
                    ? {
                        urgiisTenantCode: singleUrgTenant,
                        scopedYardCodes: tenantYardCodes(singleUrgTenant),
                      }
                    : undefined),
                  ...(usesAnyUnifiedEngine
                    ? undefined
                    : {
                        loadSourceContext: () =>
                          loadSourceCrawlContextData(source).pipe(Effect.provide(database)),
                      }),
                  resumeDays: resumeDaysForSource(source),
                  ...(options?.saveCensus ? { saveCensus: options.saveCensus } : undefined),
                  withPublishLock,
                  shouldDrain,
                  ...(recordingSources.has(source) ? { recordingEnabled: true } : undefined),
                  ...(singleUrgTenant === undefined ? { onPublished: saveHandoff } : undefined),
                  onDiagnostics:
                    singleUrgTenant !== undefined
                      ? (diagnostics) => saveDiagnostics(diagnostics, { updateLatest: false })
                      : saveDiagnostics,
                  ...(singleUrgTenant === undefined
                    ? {
                        onProviderStatus: (state: ProviderReportState) =>
                          reportProviderStatus(source, state),
                        ...(options?.onAttemptFailure !== undefined
                          ? { onAttemptFailure: options.onAttemptFailure }
                          : undefined),
                        onTerminalFailure: emitTerminalSourceFailureWebhook,
                      }
                    : undefined),
                  onYardDropPreserved: emitYardDropPreservedWebhook,
                  ...(engineBucket !== undefined
                    ? { onYardContacts: emitYardContactsWebhook(engineBucket) }
                    : undefined),
                };

                const outcome = yield* runSource(
                  !usesAnyUnifiedEngine && INCREMENTAL_CURSOR_SOURCES.has(source)
                    ? {
                        ...runParams,
                        loadPreviousCursorRecord: () => loadPreviousCursorRecord(source),
                        onTerminalCursor:
                          singleUrgTenant !== undefined && mergeSingleTenantCursor
                            ? (record) =>
                                mergeSingleTenantCursor(singleUrgTenant, params.day, record)
                            : saveTerminalCursor,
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

                if (outcome.status === "published" && singleUrgTenant === undefined) {
                  const skipYards =
                    source === "urgiis" && options?.scheduleUrgiisYardRetries
                      ? yield* options.scheduleUrgiisYardRetries(
                          params.day,
                          outcome.runId,
                          yield* Clock.currentTimeMillis,
                        )
                      : undefined;

                  if (options?.reportQuietYards) {
                    yield* options.reportQuietYards(source, params.day, outcome.runId, skipYards);
                  }
                }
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

  const urgDay = days.find((d) => d.source === "urgiis");

  const sharedGroupDeferred =
    params.urgiisTenantCode !== undefined &&
    due.length === 0 &&
    !paused.has("urgiis") &&
    urgDay?.published === true &&
    !canClaimSharedOriginGroup({ source: "urgiis", days, nowMs });

  return {
    day: params.day,
    status: "ok" as const,
    dueCount: due.length,
    processedCount: executedOutcomes.length,
    ...(heldLargeSources.length > 0 ? { heldLargeSources } : undefined),
    drained: drainedDuringPass,
    ...(sharedGroupDeferred ? { sharedGroupDeferred: true } : undefined),
    outcomes,
  };
});

// Cloudflare Workers placement (`placement.region`) only applies to default
// `fetch()` invocations, never to Service Binding RPC methods or `scheduled()`.
// Bind `IngestionHttpRunner` via HTTP Service Binding `fetch()` so cron passes
// running on non-US colos execute pure-HTTP crawls in the US-placed HTTP runner.
const bindDailyIngestionHttpRunnerEndpoints = <R>(
  httpRunner: Effect.Effect<Cloudflare.Worker, never, R>,
) =>
  Effect.gen(function* () {
    const httpRunnerWorker = yield* httpRunner;

    const fetchHttpRunner = yield* Cloudflare.Workers.Fetch(httpRunnerWorker).pipe(
      Effect.provide(Cloudflare.Workers.FetchBinding),
    );

    const callHttpWorker = (body: string, authorization: string) =>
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

    const callHttpWorkerEngineFetch = (
      body: string,
      authorization: string,
    ): Effect.Effect<RemoteEngineFetchSendResult> =>
      Effect.gen(function* () {
        const response = yield* fetchHttpRunner(
          buildHttpRunnerEngineFetchRequest(body, authorization),
        ).pipe(Effect.provide(RuntimeContext.phantom));

        return {
          status: response.status,
          text: yield* response.text,
        };
      }).pipe(
        Effect.timeout(CONTAINER_CHUNK_TIMEOUT),
        Effect.catchCause((cause) =>
          Effect.succeed({
            status: 503,
            text: `Ingestion HTTP runner engine fetch failed: ${String(cause)}`,
          }),
        ),
      );

    return { callHttpWorker, callHttpWorkerEngineFetch };
  });

export const bindDailyIngestionHttpRunner = <R>(
  httpRunner: Effect.Effect<Cloudflare.Worker, never, R>,
) =>
  bindDailyIngestionHttpRunnerEndpoints(httpRunner).pipe(
    Effect.map(({ callHttpWorker }) => callHttpWorker),
  );

export const dailyIngestionProps = Effect.gen(function* () {
  const stageConfig = yield* resolveIngestionStage;
  const workerUrl = yield* stageWorkerUrl(stageConfig);
  const env: Record<string, string | Redacted.Redacted<string>> = {};
  const op = yield* operatorKey;
  const url = yield* containerUrl;
  const sec = yield* containerSecret;
  const enabled = yield* enabledSourcesEnv;
  const autonomous = yield* autonomousSourcesEnv;
  const recordingSources = yield* recordingSourcesEnv;
  const appUrl = yield* appUrlEnv;
  const donorMirrorUrl = yield* donorMirrorUrlEnv;
  const donorMirrorToken = yield* parallelOracleKeyEnv;

  env.INGESTION_WORKER_URL = workerUrl;
  env.NEXT_PUBLIC_APP_URL = Option.getOrElse(appUrl, () => DEFAULT_PHOTO_APP_ORIGIN);

  if (Option.isSome(op)) env.INGESTION_OPERATOR_KEY = Redacted.value(op.value);

  if (Option.isSome(url)) env.INGESTION_CONTAINER_URL = url.value;

  if (Option.isSome(sec)) env.INGESTION_CONTAINER_SECRET = Redacted.value(sec.value);

  if (Option.isSome(enabled)) env.INGESTION_ENABLED_SOURCES = enabled.value;

  if (Option.isSome(autonomous)) env.AUTONOMOUS_CONTAINER_SOURCES = autonomous.value;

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

    if (
      Option.isSome(donorMirrorToken) &&
      optionalNonEmptyRedacted(donorMirrorToken) !== undefined
    ) {
      env.DONOR_PHOTO_MIRROR_TOKEN = donorMirrorToken.value;
      // Workers cannot fetch same-account *.workers.dev URLs (Error 1042);
      // route through the public Worker route (100:: AAAA placeholder in
      // alchemy.dns.ts) with global_fetch_strictly_public.
      env.DONOR_PHOTO_MIRROR_URL = Option.getOrElse(donorMirrorUrl, () =>
        Option.getOrElse(appUrl, () => DEFAULT_PHOTO_APP_ORIGIN),
      );
    }
  }

  return {
    name: stageConfig.dailyIngestionWorkerName,
    main: import.meta.url,
    build: workerBuild,
    workersDev: true,
    compatibility: {
      date: "2026-09-08",
      flags: ["nodejs_compat" as const, "global_fetch_strictly_public" as const],
    },
    limits: { cpuMs: 300_000 },
    ...(stageConfig.cronEnabled ? undefined : { crons: [] }),
    env,
  };
});

const noErr = Effect.catchCause(() => Effect.succeed(Option.none()));
const AUTO_START_TIMEOUT = "30 seconds" as const;
const AUTO_STOP_TIMEOUT = "35 seconds" as const;
const AUTO_DESTROY_TIMEOUT = "15 seconds" as const;

export const createAutonomousCoordinatorDo = (
  deps: {
    readonly storage: AutonomousDoStorage;
    readonly bucket: HandoffBucket & StreamingAutonomousBucket;
    readonly database: Layer.Layer<SqlClient.SqlClient, unknown>;
    readonly autoSlotFor: (key: AutonomousRunnerKey) => {
      readonly startRun: (
        body: string,
        auth: string,
      ) => Effect.Effect<unknown, unknown, RuntimeContext>;
      readonly checkpointAndStop: (auth: string) => Effect.Effect<unknown, unknown, RuntimeContext>;
      readonly destroy: () => Effect.Effect<unknown, unknown, RuntimeContext>;
    };
    readonly publishHooks: Omit<
      Parameters<typeof publishAutonomousManifest>[0],
      "permit" | "bucket" | "saveCensus"
    > & { readonly saveCensus: SaveSourceCensus };
    readonly now?: () => Effect.Effect<number>;
    readonly leaseFactory?: Parameters<typeof createAutonomousDoRuntime>[0]["leaseFactory"];
    readonly betterStackFetch?: BetterStackFetch;
  },
  runtimeConfigLayer: Layer.Layer<never>,
) =>
  Effect.gen(function* () {
    const withConfig = <A, E, R>(e: Effect.Effect<A, E, R>) =>
      e.pipe(Effect.provide(runtimeConfigLayer));

    const now = deps.now ?? (() => Clock.currentTimeMillis);

    const enabledAuto = parseAutonomousSources(
      Option.getOrUndefined(yield* withConfig(autonomousSourcesEnv).pipe(noErr)),
    );

    let doRuntime: ReturnType<typeof createAutonomousDoRuntime> | null = null;

    const runtime = createAutonomousDoRuntime({
      storage: deps.storage,
      bucket: deps.bucket,
      kernelUsageStore: deps.publishHooks.kernelUsageStore ?? {
        merge: (source, month, events) =>
          mergeKernelUsageEntries(deps.bucket, source, month, events).pipe(Effect.asVoid),
      },
      leaseFactory: deps.leaseFactory,
      now,
      utcDay,
      enabledRunners: () => enabledAuto,
      listLegacyDays: (d) => listSourceDays(d).pipe(Effect.provide(deps.database)),
      readPausedSources: (ms) => readPausedSources(ms).pipe(Effect.provide(deps.database)),
      queryCommittedRunIds: () =>
        queryAutonomousCommittedRunIds().pipe(Effect.provide(deps.database)),
      dispatchEffect: (eff) =>
        Effect.gen(function* () {
          if (eff.tag === "StartPublish") {
            const outcome = yield* publishAutonomousManifest({
              ...deps.publishHooks,
              permit: eff.permit,
              bucket: deps.bucket,
            }).pipe(Effect.provide(deps.database));

            if (doRuntime) yield* doRuntime.publishResult(eff.permit, outcome);

            return;
          }

          const sec = yield* containerSecret.pipe(noErr);

          if (Option.isNone(sec)) {
            return yield* Effect.fail(
              new AutonomousConfigurationError("INGESTION_CONTAINER_SECRET is not configured."),
            );
          }

          const auth = containerSecretHeader(sec.value);

          const slot = deps.autoSlotFor(
            eff.tag === "StartContainer" ? eff.lease.runnerKey : eff.key,
          );

          if (eff.tag !== "StartContainer") {
            yield* onPh(
              eff.tag === "RequestCheckpointAndStop"
                ? slot.checkpointAndStop(auth)
                : slot.destroy(),
            ).pipe(
              Effect.timeout(
                eff.tag === "RequestCheckpointAndStop" ? AUTO_STOP_TIMEOUT : AUTO_DESTROY_TIMEOUT,
              ),
            );

            return;
          }

          const resolvedWorkerUrl = yield* workerUrlEnv.pipe(noErr);

          if (Option.isNone(resolvedWorkerUrl)) {
            return yield* Effect.fail(
              new AutonomousConfigurationError("INGESTION_WORKER_URL is not configured."),
            );
          }

          const { runnerKey, day, runId } = eff.lease;
          const tenant = tenantOfRunnerKey(runnerKey);

          const startCtx = yield* loadAutonomousStartContext({
            runnerKey,
            day,
            runId,
            nowMs: yield* now(),
            bucket: deps.bucket,
            incrementalSources: INCREMENTAL_CURSOR_SOURCES,
            recordingSources: parseRecordingSources(
              Option.getOrUndefined(yield* recordingSourcesEnv.pipe(noErr)),
            ),
            loadSourceContext: (s) =>
              loadSourceCrawlContextData(s).pipe(Effect.provide(deps.database)),
          });

          const body = JSON.stringify({
            ...eff.lease,
            source: sourceOfRunnerKey(runnerKey),
            ...(tenant ? { urgiisTenantCode: tenant } : undefined),
            workerUrl: resolvedWorkerUrl.value,
            checkpointKey: eff.cp,
            ...startCtx,
          });

          return yield* onPh(slot.startRun(body, auth)).pipe(Effect.timeout(AUTO_START_TIMEOUT));
        }),
      reportProvider: (source, status) =>
        reportBetterStackStatus(source, status, deps.betterStackFetch),
      ...(deps.publishHooks.onTerminalFailure
        ? { onFailureThreshold: deps.publishHooks.onTerminalFailure }
        : undefined),
    });

    doRuntime = runtime;

    return {
      trigger: (...a: Parameters<typeof runtime.trigger>) => withConfig(runtime.trigger(...a)),
      callback: (...a: Parameters<typeof runtime.callback>) => withConfig(runtime.callback(...a)),
      publishResult: (...a: Parameters<typeof runtime.publishResult>) =>
        withConfig(runtime.publishResult(...a)),
      setDrain: (...a: Parameters<typeof runtime.setDrain>) => withConfig(runtime.setDrain(...a)),
      clearDrain: () => withConfig(runtime.clearDrain()),
      authorizeR2: (...a: Parameters<typeof runtime.authorizeR2>) =>
        withConfig(runtime.authorizeR2(...a)),
      alarm: () => withConfig(runtime.alarm()),
      status: () => withConfig(runtime.status()),
    };
  });

export default DailyIngestion.make(
  Effect.gen(function* () {
    if (globalThis.__ALCHEMY_RUNTIME__) return { main: import.meta.url };

    return yield* dailyIngestionProps.pipe(Effect.orDie);
  }),
  Effect.gen(function* () {
    const database = yield* requestDatabase;

    const { callHttpWorker, callHttpWorkerEngineFetch } =
      yield* bindDailyIngestionHttpRunnerEndpoints(IngestionHttpRunner);

    const saveWorker = yield* Cloudflare.Workers.Fetch(yield* CrawlSaves).pipe(
      Effect.provide(Cloudflare.Workers.FetchBinding),
    );

    const askSaveWorker: AskSaveWorker = (request) =>
      saveWorker(request).pipe(Effect.provide(RuntimeContext.phantom));

    const containerNamespace = yield* IngestionContainerRunner;
    const autoBasicNamespace = yield* AutonomousContainerBasic;

    const handoffBucket = yield* Cloudflare.R2.ReadWriteBucket(handoffSnapshots).pipe(
      Effect.provide(Cloudflare.R2.ReadWriteBucketBinding),
    );

    const saveCensus = saveBesideDatabase(askSaveWorker, reportMisplacedSave(handoffBucket));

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

    const reportQuietYards = (
      source: IngestionSource,
      day: typeof IngestionDay.Type,
      runId?: string,
      skipYards?: ReadonlySet<string>,
    ) =>
      reportUnreadYards({
        source,
        day,
        ...(runId !== undefined ? { runId } : undefined),
        ...(skipYards !== undefined && skipYards.size > 0 ? { skipYards } : undefined),
        bucket: handoffBucket,
        database,
        send: sendOpsWebhook,
      }).pipe(Effect.asVoid);

    const saveDiagnostics = (
      diagnostics: RunDiagnostics,
      options?: { readonly updateLatest?: boolean },
    ) =>
      storeRunDiagnostics(handoffBucket, diagnostics, options).pipe(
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

    const progressStoreForScope = (source: IngestionSource, checkpointScope: string) =>
      createSourceProgressStore(handoffBucket, source, checkpointScope);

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
      reserve: (source, month, row) =>
        mergeKernelUsageEntries(handoffBucket, source, month, [row]).pipe(Effect.asVoid),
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
      onPh(containerNamespace.getByName(slotName).runChunk(body, authorization)).pipe(
        Effect.timeout(CONTAINER_CHUNK_TIMEOUT),
        Effect.catchCause((cause) =>
          Effect.succeed({
            status: 503,
            text: `Ingestion container Durable Object failed: ${String(cause)}`,
          }),
        ),
      );

    const callContainerEngineFetch = (
      slotName: string,
      body: string,
      authorization: string,
    ): Effect.Effect<RemoteEngineFetchSendResult> =>
      onPh(containerNamespace.getByName(slotName).engineFetch(body, authorization)).pipe(
        Effect.timeout(CONTAINER_CHUNK_TIMEOUT),
        Effect.catchCause((cause) =>
          Effect.succeed({
            status: 503,
            text: `Ingestion container engine fetch failed: ${String(cause)}`,
          }),
        ),
      );

    const callContainerHealth = (slotName: string): Effect.Effect<RemoteEngineFetchSendResult> =>
      onPh(containerNamespace.getByName(slotName).health()).pipe(
        Effect.timeout(CONTAINER_WARMUP_TIMEOUT),
        Effect.catchCause((cause) =>
          Effect.succeed({
            status: 503,
            text: `Ingestion container health warmup failed: ${String(cause)}`,
          }),
        ),
      );

    const stopContainer = (slotName: string) =>
      containerSecret.pipe(
        Effect.flatMap((secret) =>
          onPh(
            containerNamespace
              .getByName(slotName)
              .stop(Option.isSome(secret) ? containerSecretHeader(secret.value) : undefined),
          ),
        ),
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

    const autoSlotFor = (key: AutonomousRunnerKey) => autoBasicNamespace.getByName(key);
    const reportedSystemicOutages = new Set<string>();

    const reportAttemptFailure = (failure: AttemptFailureEvent) =>
      checkAndReportSystemicOutage({
        day: failure.day,
        source: failure.source,
        error: failure.error,
        nowMs: failure.failedAt,
        bucket: handoffBucket,
        emitWebhook: sendOpsWebhook,
        reportedKeys: reportedSystemicOutages,
      }).pipe(Effect.provide(database), Effect.asVoid, Effect.ignore);

    const parseAuto = (v: Option.Option<string>) =>
      parseAutonomousSources(Option.getOrUndefined(v));

    const autoCoordLive = AutonomousCoordinatorDO.make(
      Effect.gen(function* () {
        const state = yield* Cloudflare.DurableObjectState;
        const runtimeConfigLayer = yield* workerEnvConfigLayer;

        return Effect.gen(function* () {
          const ctx = yield* RuntimeContext;

          const withCtx = <A, E>(e: Effect.Effect<A, E, RuntimeContext>) =>
            e.pipe(Effect.provideService(RuntimeContext, ctx));

          return yield* createAutonomousCoordinatorDo(
            {
              storage: {
                getMeta: () => withCtx(state.storage.get<PersistedDoMeta>(DO_META_KEY)),
                listRunners: () =>
                  withCtx(state.storage.list<AutonomousRunnerState>({ prefix: DO_RUNNER_PREFIX })),
                putBatch: (entries) => withCtx(state.storage.put(entries)),
                getAlarm: () => withCtx(state.storage.getAlarm()),
                setAlarm: (t) => withCtx(state.storage.setAlarm(t)),
              },
              bucket: handoffBucket,
              database,
              autoSlotFor,
              publishHooks: {
                saveCensus,
                checkpointStateStore,
                kernelUsageStore,
                autorecyclerOrgGeoStore,
                weberbrothersDetailCacheStore,
                yardDropGuardStore,
                onPublished: saveHandoff,
                onDiagnostics: saveDiagnostics,
                onTerminalCursor: saveTerminalCursor,
                onYardDropPreserved: emitYardDropPreservedWebhook,
                onYardContacts: emitYardContactsWebhook(handoffBucket),
                onAttemptFailure: reportAttemptFailure,
                onTerminalFailure: emitTerminalSourceFailureWebhook,
              },
            },
            runtimeConfigLayer,
          );
        });
      }),
    );

    const autoCoordNamespace = yield* AutonomousCoordinatorDO.pipe(Effect.provide(autoCoordLive));
    const autoStub = () => autoCoordNamespace.getByName("autonomous");

    const readAutoStatus = () =>
      onPh(autoStub().status()).pipe(Effect.catchCause(() => Effect.succeed(null)));

    const readAutonomousActiveToday = (day: typeof IngestionDay.Type) =>
      readAutoStatus().pipe(
        Effect.map((snap) =>
          snap
            ? snap.runners.flatMap(([k, r]) => (r.tag !== "IDLE" && r.day === day ? [k] : []))
            : [],
        ),
      );

    let enqueueOperatorPass:
      | ((request: OperatorPassRequest) => Effect.Effect<EnqueueOperatorPassResult, unknown>)
      | null = null;

    const scheduleUrgiisYardRetries = (
      day: typeof IngestionDay.Type,
      runId: string,
      nowMs: number,
    ): Effect.Effect<ReadonlySet<string>> => {
      const enqueue = enqueueOperatorPass;

      if (enqueue === null) return Effect.succeed(new Set<string>());

      return scheduleUrgiisYardRetriesInBucket({
        bucket: handoffBucket,
        day,
        runId,
        nowMs,
        enqueue,
      });
    };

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
        {
          readAutonomousActiveToday,
          onAttemptFailure: reportAttemptFailure,
          reportQuietYards,
          scheduleUrgiisYardRetries,
          mergeSingleTenantTerminalCursor: (tenantCode, day, record) =>
            mergeUrgiisSingleTenantTerminalCursor({
              bucket: handoffBucket,
              tenantCode,
              day,
              record,
            }),
          progressStoreForScope,
          engineBucket: handoffBucket,
          callContainerEngineFetch,
          callContainerHealth,
          callHttpWorkerEngineFetch,
          saveCensus,
        },
      );

    const passRunnerLive = IngestionPassRunner.make(
      Effect.gen(function* () {
        const state = yield* Cloudflare.DurableObjectState;
        const runtimeConfigLayer = yield* workerEnvConfigLayer;

        return Effect.gen(function* () {
          const runtimeContext = yield* RuntimeContext;

          const withCtx = <A, E>(e: Effect.Effect<A, E, RuntimeContext>) =>
            e.pipe(Effect.provideService(RuntimeContext, runtimeContext));

          const storage: OperatorPassStorage = {
            get: (key) => withCtx(state.storage.get(key)),
            put: (key, value) => withCtx(state.storage.put(key, value)),
            getAlarm: () => withCtx(state.storage.getAlarm()),
            setAlarm: (scheduledTime) => withCtx(state.storage.setAlarm(scheduledTime)),
          };

          const coordinator = yield* createOperatorPassCoordinator({
            storage,
            now: () => Clock.currentTimeMillis,
            runPass: (pass, shouldDrain) => {
              const passInput = buildOperatorPassInput(pass);

              return executeDuePass(passInput, shouldDrain).pipe(
                Effect.provide(runtimeConfigLayer),
                Effect.tap((result) =>
                  Effect.logInfo("Daily ingestion operator pass completed", {
                    passId: pass.passId,
                    republish: pass.republish,
                    ...(passInput.urgiisTenantCode !== undefined
                      ? { urgiisTenantCode: passInput.urgiisTenantCode }
                      : undefined),
                    ...result,
                  }),
                ),
                Effect.map(summarizePassResult),
              );
            },
            canRetryUrgiisTenant: ({ day, tenantCode, runId }) =>
              canRetryUrgiisTenantFromDiagnostics({
                bucket: handoffBucket,
                day,
                tenantCode,
                runId,
              }),
            onUrgiisRetryExhausted: ({ day, runId, pendingRetryTenants }) => {
              const skipYards = new Set(
                pendingRetryTenants.flatMap((code) => tenantYardCodes(code)),
              );

              return reportQuietYards("urgiis", day, runId, skipYards).pipe(
                Effect.provide(runtimeConfigLayer),
              );
            },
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
    const passStub = () => passRunnerNamespace.getByName(OPERATOR_PASS_DO_NAME);
    enqueueOperatorPass = (request) => onPh(passStub().enqueue(request));
    const noStore = { "cache-control": "private, no-store" };

    const jsonRes = <T>(body: T, status: number) =>
      HttpServerResponse.json(body, { status, headers: noStore });

    const emptyRes = (status: number) => HttpServerResponse.empty({ status, headers: noStore });

    const textRes = (body: string) =>
      HttpServerResponse.text(body, { contentType: "application/json", headers: noStore });

    const readDrainState = () =>
      onPh(passStub().getDrainState()).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Failed to read drain state from IngestionPassRunner DO", {
            cause: Cause.pretty(cause).slice(0, 300),
          }).pipe(Effect.as({ active: false, drainUntil: null } satisfies DrainStateSnapshot)),
        ),
      );

    const readActiveSources = (
      nowMs: number,
      primaryDays?: readonly IngestionSourceDay[],
      autoStatus?: CoordinatorSnapshot | null,
    ) =>
      Effect.gen(function* () {
        const today = utcDay(nowMs);
        const daysToCheck = [...(primaryDays ?? (yield* listSourceDays(today)))];

        if (nowMs - Date.parse(today) < STALE_IN_FLIGHT_TAKEOVER_MS)
          daysToCheck.push(...(yield* listSourceDays(utcDay(nowMs - 86_400_000))));

        const auto = autoStatus !== undefined ? autoStatus : yield* readAutoStatus();

        return [
          ...new Set([
            ...activeInFlightSources(daysToCheck, nowMs),
            ...activeAutonomousSources(auto),
          ]),
        ];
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

          yield* triggerDueAutonomousRunners(
            parseAuto(yield* autonomousSourcesEnv.pipe(noErr)),
            day,
            (d) => listSourceDays(d).pipe(Effect.provide(database)),
            (keys, d) => onPh(autoStub().trigger(keys, d)),
            (ms) => readPausedSources(ms).pipe(Effect.provide(database)),
          );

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
        const rawPathname = extractRawPathname(req.originalUrl);
        const cbKind = req.method === "POST" ? parseAutonomousCallbackPath(url.pathname) : null;
        const isRec = req.method === "PUT" && url.pathname.startsWith("/internal/recordings/");

        const storageOp =
          req.method === "GET" || req.method === "PUT" || req.method === "DELETE"
            ? req.method
            : null;

        const isEngineParts =
          storageOp !== null && rawPathname.startsWith("/internal/engine-parts/");

        const storageMatch =
          storageOp && /^\/internal\/run\/([^/]+)\/storage\/(.+)$/u.exec(url.pathname);

        if (cbKind !== null || Boolean(storageMatch) || isEngineParts || isRec) {
          const secretOk = authorized(req.headers.authorization, yield* containerSecret);
          const rk = parseAutonomousSources(req.headers["x-runner-key"])[0];
          const leaseToken = req.headers["x-lease-token"] ?? "";

          if (storageOp !== null && isEngineParts) {
            const proxyResult = yield* handleEnginePartsProxyRequest({
              authorized: secretOk,
              method: storageOp,
              rawPathname,
              contentLengthHeader: req.headers["content-length"],
              contentTypeHeader: req.headers["content-type"],
              stream: req.stream,
              bucket: handoffBucket,
            });

            if (proxyResult.status === 200) {
              return HttpServerResponse.stream(proxyResult.body, {
                status: 200,
                contentType: proxyResult.contentType,
                headers: noStore,
              });
            }

            return "body" in proxyResult
              ? yield* jsonRes(proxyResult.body, proxyResult.status)
              : emptyRes(proxyResult.status);
          }

          const authRun = (op: "GET" | "PUT" | "DELETE", runId: string, key: string) =>
            rk
              ? onPh(
                  autoStub().authorizeR2(secretOk, { runnerKey: rk, runId, leaseToken }, op, key),
                )
              : Effect.succeed({ ok: false as const, status: 403 as const, reason: "No runner." });

          if (cbKind !== null) {
            if (!secretOk) return emptyRes(401);

            const decoded = decodeAutonomousCallback(
              cbKind,
              yield* req.text.pipe(Effect.catchCause(() => Effect.succeed(""))),
            );

            if (!decoded) return emptyRes(400);

            const res = yield* onPh(autoStub().callback(decoded.creds, decoded.cb));

            if (cbKind === "heartbeat" && res.ok)
              yield* onPh(autoSlotFor(decoded.creds.runnerKey).keepAlive()).pipe(Effect.ignore);

            return yield* jsonRes(res, res.status);
          }

          if (storageOp && storageMatch?.[1] && storageMatch[2]) {
            const auth = yield* authRun(
              storageOp,
              decodeURIComponent(storageMatch[1]),
              storageMatch[2],
            );

            if (!auth.ok) return yield* jsonRes({ error: auth.reason }, auth.status);

            const out = yield* handleAutonomousStorageProxy({
              grant: auth.grant,
              contentLengthHeader: req.headers["content-length"],
              contentTypeHeader: req.headers["content-type"],
              stream: req.stream,
              bucket: handoffBucket,
            });

            return "body" in out
              ? HttpServerResponse.stream(out.body, {
                  status: 200,
                  contentType: out.contentType,
                  headers: noStore,
                })
              : emptyRes(out.status);
          }

          if (leaseToken) {
            const auth = yield* authRun(
              "PUT",
              req.headers["x-run-id"] ?? "",
              url.pathname.slice("/internal/recordings/".length),
            );

            if (!auth.ok) return yield* jsonRes({ error: auth.reason }, auth.status);
          }

          const upload = yield* handleRecordingUploadRequest({
            authorized: secretOk,
            pathname: url.pathname,
            contentLengthHeader: req.headers["content-length"],
            stream: req.stream,
            bucket: handoffBucket,
          });

          return upload.body !== undefined
            ? yield* jsonRes(upload.body, upload.status)
            : emptyRes(upload.status);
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

          const operatorPasses = yield* onPh(passStub().getStatus()).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Failed to read operator pass status from Durable Object", {
                cause: Cause.pretty(cause).slice(0, 300),
              }).pipe(Effect.as(null)),
            ),
          );

          const autonomous = yield* readAutoStatus();

          const activeSources = yield* readActiveSources(
            nowMs,
            day === utcDay(nowMs) ? days : undefined,
            autonomous,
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
              autonomous,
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
                return yield* jsonRes({ error: "Invalid drain request payload." }, 400);
              }

              requestBody = decoded.success;
            }
          }

          const response = yield* handleDrainRequest(req.method, requestBody, {
            setDrain: (ttlMs) =>
              onPh(passStub().setDrain(ttlMs)).pipe(
                Effect.tap(() => onPh(autoStub().setDrain(ttlMs)).pipe(Effect.ignore)),
              ),
            clearDrain: () =>
              onPh(passStub().clearDrain()).pipe(
                Effect.tap(() => onPh(autoStub().clearDrain()).pipe(Effect.ignore)),
              ),
            getActiveSources: () => readActiveSources(nowMs),
          });

          return yield* jsonRes(response.body, response.status);
        }

        if (req.method === "POST" && url.pathname === "/smoke") {
          const smokeResponse = yield* handleIngestionSmokeRequest({
            day: utcDay(nowMs),
            containerSecret: yield* containerSecret,
            callContainer,
            stopContainer,
            callHttpWorker,
            askSaveWorker,
          });

          return yield* jsonRes(smokeResponse.body, smokeResponse.status);
        }

        if (req.method === "GET" && url.pathname.startsWith("/handoff/")) {
          const parsed = parseHandoffPath(url.pathname);

          if (!parsed) return HttpServerResponse.empty({ status: 404 });

          const body = yield* readHandoffSnapshot(handoffBucket, parsed.day, parsed.source);

          if (body === null) return HttpServerResponse.empty({ status: 404 });

          return textRes(body);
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

          return textRes(body);
        }

        if (req.method === "POST" && url.pathname === "/autonomous/destroy") {
          const d = Schema.decodeUnknownOption(Schema.Struct({ runnerKey: Schema.NonEmptyString }))(
            yield* req.json,
          );

          const rk = Option.isSome(d) ? parseAutonomousSources(d.value.runnerKey)[0] : undefined;

          if (!rk) return emptyRes(400);

          yield* onPh(autoSlotFor(rk).destroy()).pipe(
            Effect.timeout(AUTO_DESTROY_TIMEOUT),
            Effect.ignore,
          );

          return yield* jsonRes({ ok: true, destroyed: rk }, 200);
        }

        if (req.method === "POST" && url.pathname === "/run") {
          const decoded = decodeRunRequest(yield* req.json);

          if (Result.isFailure(decoded)) return yield* jsonRes({ error: decoded.failure }, 400);

          const secret = yield* containerSecret;
          const today = utcDay(nowMs);
          const body = decoded.success;

          const autoEnrolled = parseAuto(yield* autonomousSourcesEnv.pipe(noErr));

          const autoKeys = body.runners?.length
            ? parseAutonomousSources(body.runners.join(",")).filter((k) => autoEnrolled.includes(k))
            : body.urgiisTenantCode !== undefined
              ? autoEnrolled.filter((k) => k === `urgiis:${body.urgiisTenantCode}`)
              : autoEnrolled.filter((k) => body.sources?.includes(sourceOfRunnerKey(k)));

          if (body.runners?.length && autoKeys.length === 0)
            return yield* jsonRes({ day: today, status: "not_enrolled", outcomes: [] }, 403);

          const enabled = parseEnabledSources(Option.getOrUndefined(yield* enabledSourcesEnv));

          const runLegacy = (reqBody: typeof RunRequest.Type) =>
            handleOperatorRunRequest(reqBody, today, {
              isConfigured: Option.isSome(secret),
              enabledSources: enabled,
              enqueue: (r) => onPh(passStub().enqueue(r)),
              isSourcePublishedToday: (source, day) =>
                listSourceDays(day).pipe(
                  Effect.provide(database),
                  Effect.map((rows) => rows.some((row) => row.source === source && row.published)),
                ),
            });

          if (autoKeys.length === 0)
            return yield* runLegacy(body).pipe(Effect.flatMap((r) => jsonRes(r.body, r.status)));

          if (body.day !== undefined && body.day !== today)
            return yield* jsonRes({ error: "Requested day must match current UTC day." }, 400);

          if (Option.isNone(secret))
            return yield* jsonRes({ day: today, status: "unconfigured", outcomes: [] }, 200);

          const { days: todayRows, paused: pausedToday } = yield* Effect.gen(function* () {
            const days = yield* listSourceDays(today);
            const paused = yield* readPausedSources(nowMs);

            return { days, paused };
          }).pipe(Effect.provide(database));

          const allowedAutoKeys: AutonomousRunnerKey[] = [];

          const blockedAuto: Array<{
            readonly runnerKey: AutonomousRunnerKey;
            readonly reason: string;
          }> = [];

          for (const k of autoKeys) {
            const src = sourceOfRunnerKey(k);

            if (pausedToday.has(src)) {
              blockedAuto.push({ runnerKey: k, reason: `Source ${src} is paused.` });
              continue;
            }

            const gate = canStartAutonomousRunner(k, today, autoEnrolled, todayRows);

            if (!gate.allowed) {
              blockedAuto.push({ runnerKey: k, reason: gate.reason });
              continue;
            }

            allowedAutoKeys.push(k);
          }

          const republish = body.republish ?? false;
          const autoSrcs = new Set(autoKeys.map(sourceOfRunnerKey));
          const legacySources = (body.sources ?? []).filter((s) => !autoSrcs.has(s));

          if (allowedAutoKeys.length === 0 && legacySources.length === 0)
            return yield* jsonRes({ status: "blocked", day: today, blocked: blockedAuto }, 409);

          const emptyStarted: AutonomousRunnerKey[] = [];

          const triggered =
            allowedAutoKeys.length > 0
              ? yield* onPh(autoStub().trigger(allowedAutoKeys, today, republish))
              : { day: today, started: emptyStarted };

          if (legacySources.length === 0)
            return yield* jsonRes(
              {
                status: "triggered",
                day: today,
                republish,
                autonomous: triggered,
                ...(blockedAuto.length > 0 ? { blocked: blockedAuto } : undefined),
              },
              202,
            );

          return yield* runLegacy({ ...body, sources: legacySources }).pipe(
            Effect.flatMap((r) =>
              jsonRes(
                {
                  legacy: r.body,
                  autonomous: triggered,
                  ...(blockedAuto.length > 0 ? { blocked: blockedAuto } : undefined),
                },
                r.status,
              ),
            ),
          );
        }

        return HttpServerResponse.empty({ status: 404 });
      }).pipe(Effect.catch(() => Effect.succeed(emptyRes(500)))),
    };
  }).pipe(Effect.provide(Cloudflare.Workers.CronEventSourceLive)),
);
