import { createHash, timingSafeEqual } from "node:crypto";
import { RuntimeContext } from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import { IngestionSource } from "@junkyard-index/inventory/source";
import { Cause, Clock, Config, Effect, Layer, Option, Redacted, Result, Schema } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import type { SqlClient } from "effect/sql";
import { requestDatabase } from "./infrastructure/database.ts";
import { workerBuild } from "./infrastructure/worker-build.ts";
import {
  DEFAULT_BETTER_STACK_STATUS_PAGE_ID,
  parseBetterStackProviders,
  reportBetterStackProvider,
  type ProviderReportState,
} from "./ingestion/better-stack-providers.ts";
import {
  runSourceDailyIngestion,
  type ProgressCheckpointStore,
  type TerminalSourceFailure,
} from "./ingestion/census-driver.ts";
import { emitOpsWebhook } from "./telemetry/ops-webhook.ts";
import {
  containerChunkRunner,
  httpChunkRunner,
  type ChunkRunnerSendResult,
} from "./ingestion/container-client.ts";
import { containerSecretHeader, IngestionContainerRunner } from "./ingestion/container-do.ts";
import {
  buildHttpRunnerChunkRequest,
  IngestionHttpRunner,
} from "./ingestion/http-runner-worker.ts";
import { isWorkerHttpSource } from "./ingestion/worker-http-sources.ts";
import { IngestionDay, type SourceRunOutcome } from "./ingestion/contracts.ts";
import {
  listResumableSources,
  listSourceDays,
  listSourceLastPublishedAt,
} from "./ingestion/day-store.ts";
import {
  clearProgressCheckpoint,
  deleteBucketKeys,
  parseDiagnosticsPath,
  parseHandoffPath,
  readHandoffSnapshot,
  readProgressCheckpoint,
  readRunDiagnostics,
  readStreamedVehiclePart,
  readTerminalCursor,
  storeHandoffSnapshot,
  storeProgressCheckpoint,
  storeRunDiagnostics,
  storeStreamedVehiclePart,
  storeTerminalCursor,
  type HandoffBucket,
  type TerminalCursorRecord,
  type HandoffSnapshot,
} from "./ingestion/handoff-store.ts";
import type { RunDiagnostics } from "./ingestion/run-diagnostics.ts";
import { readPausedSources } from "./source-pause.ts";
import {
  dueSources,
  hasActiveLargeSource,
  nextRetryAt,
  parseEnabledSources,
  partitionPassExecutions,
  passComplete,
  selectPassBatch,
  selectPassSources,
} from "./ingestion/schedule.ts";

export class DailyIngestion extends Cloudflare.Worker<DailyIngestion, {}>()("DailyIngestion") {}

const PROGRESS_CHECKPOINT_RETENTION_SECONDS = 60 * 60 * 24 * 7;

const handoffSnapshots = Cloudflare.R2.Bucket("HandoffSnapshots", {
  lifecycleRules: [
    {
      id: "expire-progress-checkpoints",
      prefix: "progress/v2/",
      deleteObjectsTransition: {
        condition: { type: "Age", maxAge: PROGRESS_CHECKPOINT_RETENTION_SECONDS },
      },
    },
  ],
});

const passCron = "*/5 4-23 * * *";
const CRON_BATCH_LIMIT = 24;
const CONTAINER_CONCURRENCY = 2;
const HTTP_WORKER_CONCURRENCY = 6;
const SOFT_PASS_DEADLINE_MS = 7 * 60 * 1000;
const CONTAINER_CHUNK_TIMEOUT = "4 minutes" as const;
const CONTAINER_STOP_TIMEOUT = "15 seconds" as const;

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

const RunRequest = Schema.Struct({
  day: Schema.optionalKey(IngestionDay),
  sources: Schema.optionalKey(Schema.Array(IngestionSource)),
  maxSources: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 94 }))),
  republish: Schema.optionalKey(Schema.Boolean),
});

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
    load: (day, checkpointSource) =>
      readProgressCheckpoint(handoffBucket, day, checkpointSource).pipe(
        Effect.catchCause(() => Effect.succeed(null)),
      ),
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

interface PassInput {
  readonly day: typeof IngestionDay.Type;
  readonly requestedSources?: readonly IngestionSource[];
  readonly maxSources?: number;
  readonly republish?: boolean;
}

const runDuePass = Effect.fnUntraced(function* <DbErr>(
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
  saveTerminalCursor: (record: TerminalCursorRecord) => Effect.Effect<void>,
  loadPreviousCursor: (source: IngestionSource) => Effect.Effect<unknown>,
  progressStoreForSource: (source: IngestionSource) => ProgressCheckpointStore,
  reportProviderStatus: (
    source: IngestionSource,
    state: ProviderReportState,
  ) => Effect.Effect<void>,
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

  const enabled = selectPassSources(
    parseEnabledSources(Option.getOrUndefined(rawEnabled)),
    params.requestedSources,
  );

  if (enabled === null) return { day: params.day, status: "not_enrolled" as const, outcomes: [] };

  if (!enabled.length) return { day: params.day, status: "disabled" as const, outcomes: [] };

  const nowMs = yield* Clock.currentTimeMillis;
  const passDeadlineMs = nowMs + SOFT_PASS_DEADLINE_MS;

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
    enabledSources: enabled,
    pausedSources: paused,
    nowMs,
    lastPublishedAt,
    resumableSources,
    republish,
  });

  const batch = selectPassBatch({
    due,
    maxSources: params.maxSources,
    largeSources: LARGE_SOURCES,
    explicitRequest: params.requestedSources !== undefined,
    activeLargeInFlight: hasActiveLargeSource({ days, largeSources: LARGE_SOURCES, nowMs }),
    days,
    nowMs,
  });

  // Partition Container-only sources onto fixed container pool lanes
  // (pool-0..pool-1, or pool-large for solo large sources) and pure-HTTP
  // sources onto separate zero-container-cost IngestionHttpRunner lanes
  // (up to HTTP_WORKER_CONCURRENCY) so slow container crawls never block
  // fast HTTP or cooldown-retrying sources. Each container slot stops
  // immediately when its lane finishes so idle containers never bill.
  const isSoloLarge = batch.length === 1 && batch[0] !== undefined && LARGE_SOURCES.has(batch[0]);
  const useExternalContainerUrl = Option.isSome(baseUrl);

  const executionLanes = partitionPassExecutions({
    batch,
    isHttpSource: (source) => !useExternalContainerUrl && isWorkerHttpSource(source),
    isSoloLarge,
    containerConcurrency: CONTAINER_CONCURRENCY,
    httpConcurrency: HTTP_WORKER_CONCURRENCY,
  });

  const laneResults = yield* Effect.forEach(
    executionLanes,
    (lane) => {
      const slotName = lane.slotName;
      let usedContainer = false;

      return Effect.gen(function* () {
        const laneOutcomes: SourceRunOutcome[] = [];

        for (const source of lane.sources) {
          const currentMs = yield* Clock.currentTimeMillis;

          if (currentMs >= passDeadlineMs) break;

          const runId = `cf-${source}-${params.day}-${currentMs}`;

          const runner = Option.isSome(baseUrl)
            ? httpChunkRunner(baseUrl.value, secret.value)
            : isWorkerHttpSource(source)
              ? containerChunkRunner((body) =>
                  callHttpWorker(body, containerSecretHeader(secret.value)),
                )
              : containerChunkRunner((body) => {
                  usedContainer = true;

                  return callContainer(slotName, body, containerSecretHeader(secret.value));
                });

          const runParams: Parameters<typeof runSourceDailyIngestion>[0] = {
            source,
            day: params.day,
            runId,
            runner,
            deadlineMs: passDeadlineMs,
            republish,
            progressStore: progressStoreForSource(source),
            resumeDays: RESUME_DAYS[source] ?? 0,
            onPublished: saveHandoff,
            onDiagnostics: saveDiagnostics,
            onProviderStatus: (state) => reportProviderStatus(source, state),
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

          const outcome = yield* runSourceDailyIngestion(
            INCREMENTAL_CURSOR_SOURCES.has(source)
              ? {
                  ...runParams,
                  loadPreviousCursor: () => loadPreviousCursor(source),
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
  );

  const outcomes = laneResults.flat();

  return {
    day: params.day,
    status: "ok" as const,
    dueCount: due.length,
    processedCount: outcomes.length,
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

export default DailyIngestion.make(
  Effect.gen(function* () {
    if (globalThis.__ALCHEMY_RUNTIME__) return { main: import.meta.url };

    const env: Record<string, string> = {};
    const op = yield* operatorKey.pipe(Effect.orDie);
    const url = yield* containerUrl.pipe(Effect.orDie);
    const sec = yield* containerSecret.pipe(Effect.orDie);
    const enabled = yield* enabledSourcesEnv.pipe(Effect.orDie);
    const bsProviders = optionalNonEmptyRedacted(yield* betterStackProvidersEnv.pipe(Effect.orDie));
    const bsApiToken = optionalNonEmptyRedacted(yield* betterStackApiTokenEnv.pipe(Effect.orDie));
    const opsUrl = optionalNonEmptyRedacted(yield* opsWebhookUrlEnv.pipe(Effect.orDie));
    const opsSecret = optionalNonEmptyRedacted(yield* opsWebhookSecretEnv.pipe(Effect.orDie));

    const bsStatusPageId = parseOptionalStatusPageId(
      yield* betterStackStatusPageIdEnv.pipe(Effect.orDie),
    );

    if (Option.isSome(op)) env.INGESTION_OPERATOR_KEY = Redacted.value(op.value);

    if (Option.isSome(url)) env.INGESTION_CONTAINER_URL = url.value;

    if (Option.isSome(sec)) env.INGESTION_CONTAINER_SECRET = Redacted.value(sec.value);

    if (Option.isSome(enabled)) env.INGESTION_ENABLED_SOURCES = enabled.value;

    if (bsProviders !== undefined) env.BETTERSTACK_PROVIDERS = bsProviders;

    if (bsApiToken !== undefined) env.BETTERSTACK_API_TOKEN = bsApiToken;

    if (bsStatusPageId !== undefined) env.BETTERSTACK_STATUS_PAGE_ID = String(bsStatusPageId);

    if (opsUrl !== undefined && opsSecret !== undefined) {
      env.JUNKYARD_OPS_WEBHOOK_URL = opsUrl;
      env.JUNKYARD_OPS_WEBHOOK_SECRET = opsSecret;
    }

    return {
      name: "junkyard-index-daily-ingestion",
      main: import.meta.url,
      build: workerBuild,
      workersDev: true,
      compatibility: { date: "2026-09-08", flags: ["nodejs_compat"] },
      limits: { cpuMs: 300_000 },
      env,
    };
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
        Effect.asVoid,
        Effect.tapCause(() =>
          Effect.logWarning("Failed to write ingestion terminal cursor to R2", {
            source: record.source,
            day: record.day,
          }),
        ),
        Effect.ignore,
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

    const loadPreviousCursor = (source: IngestionSource) =>
      readTerminalCursor(handoffBucket, source).pipe(
        Effect.map((record) => record?.terminalCursor),
        Effect.catchCause(() => Effect.succeed(undefined)),
      );

    const progressStoreForSource = (source: IngestionSource) =>
      createSourceProgressStore(handoffBucket, source);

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

    const reportProviderStatus = (source: IngestionSource, state: ProviderReportState) =>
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

    yield* Cloudflare.Workers.cron(passCron, ({ scheduledTime }) =>
      Effect.gen(function* () {
        const day = utcDay(Number(scheduledTime));

        const result = yield* runDuePass(
          { day, maxSources: CRON_BATCH_LIMIT, republish: false },
          database,
          callHttpWorker,
          callContainer,
          stopContainer,
          saveHandoff,
          saveDiagnostics,
          saveTerminalCursor,
          loadPreviousCursor,
          progressStoreForSource,
          reportProviderStatus,
        );

        yield* Effect.logInfo("Daily ingestion cron tick", result);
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

    return {
      fetch: Effect.gen(function* () {
        const req = yield* HttpServerRequest.HttpServerRequest;
        const expected = yield* operatorKey;

        if (!authorized(req.headers.authorization, expected))
          return HttpServerResponse.empty({ status: 401 });

        const url = new URL(req.originalUrl);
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

          return yield* HttpServerResponse.json({
            day,
            enabledCount: enabled.length,
            pausedCount: paused.size,
            due: dueSources({
              days,
              enabledSources: enabled,
              pausedSources: paused,
              nowMs,
              lastPublishedAt,
              resumableSources,
            }),
            nextRetryAt: nextRetryAt({ days, enabledSources: enabled, pausedSources: paused }),
            complete: passComplete({ days, enabledSources: enabled, pausedSources: paused }),
            days,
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

          const parsed = yield* Schema.decodeUnknownEffect(RunRequest)(rawBody).pipe(
            Effect.mapError(() => "Invalid run request payload."),
            Effect.flatMap((body) => planRunRequest(body, utcDay(nowMs))),
            Effect.result,
          );

          if (Result.isFailure(parsed)) {
            return yield* HttpServerResponse.json(
              { error: parsed.failure },
              { status: 400, headers: { "cache-control": "private, no-store" } },
            );
          }

          const result = yield* runDuePass(
            parsed.success,
            database,
            callHttpWorker,
            callContainer,
            stopContainer,
            saveHandoff,
            saveDiagnostics,
            saveTerminalCursor,
            loadPreviousCursor,
            progressStoreForSource,
            reportProviderStatus,
          );

          return yield* HttpServerResponse.json(result, {
            status: result.status === "not_enrolled" ? 403 : 200,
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
