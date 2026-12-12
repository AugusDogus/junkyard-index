import { partsGaloreRecovery } from "./partsgalore-recovery";
import { partsGaloreScheduledDays } from "./partsgalore-selection";
import { armyOrdinaryCapture } from "./army-ordinary";
import { armyEnrollments } from "./army-ordinary-selection";
import { configuredArioOrdinaryCapture } from "./autorecycler-ordinary-retention";
import { tryReadCloudflareHandoff } from "./cloudflare-handoff";
import { installCrawlOriginGuard } from "./crawl-origin-guard";
import { configuredProviderReceipts } from "./ordinary-provider-receipt-store";
import {
  retainWrenchApartAccepted,
  retainWrenchApartChunk,
} from "./wrenchapart-archive-writer";
import {
  captureWrenchApartChunk,
  wrenchApartCaptureDay,
  wrenchApartConfiguredDay,
} from "./wrenchapart-observed";
import { capturePullNSaveChunk } from "./pullnsave-observation";
import {
  pullNSaveCaptureEnabled,
  retainPublishedPullNSave,
} from "./pullnsave-ordinary-archive";
import { pypNativeCaptureDay } from "./pyp-field-step";
import { collectPypNative, pypArchiveWriter } from "./pyp-native-capture";
import { observePypNativeChunk } from "./pyp-native-observer";
import type { SealPypChunk } from "./pyp-native-checkpoint";
import { row52CaptureConfig, type Row52Run } from "./row52-capture";
import {
  configuredChesterfieldArchive,
  retainChesterfieldAccepted,
} from "./chesterfield-archive-writer";
import { captureChesterfieldChunk } from "./chesterfield-observed";
import { wireHash } from "./chesterfield-wire";
import { scheduleBristolMirror } from "./bristol-forward-retention";
import { bristolDeliveryWriter } from "./bristol-delivery-store";
import {
  armyDeliveryPrefix,
  partsGaloreDeliveryPrefix,
  type DeliveryPrefix,
  sourceDeliveryPrefixes,
  type BristolStep,
} from "./bristol-delivery-receipt";
import { retainUrgiisCompletion } from "./urgiis-completion";
import { EntityConflictError } from "workflow/internal/errors";
import { VIN_CANONICAL_SEARCH_SCHEMA_VERSION } from "~/lib/search-index-schema";
import { SearchIndexSchemaMarker } from "./search-index-schema-marker";
import {
  canonicalizeBackfilledVinVehicles,
  canonicalizeVinVehicles,
} from "./vin-canonicalization";
import { validationRejectionKind } from "./ingestion-validation";
import type { DurableWorkflowCursor } from "./durable-workflow-cursor";
import { ALGOLIA_INDEX_NAME, getAlgoliaAdminClient } from "~/lib/algolia";
import {
  cleanupInactiveRunRebuild,
  cleanupStaleRebuildIndices,
} from "./algolia-rebuild-index";
import { env } from "~/env";
import { isIngestionSource } from "~/lib/ingestion-source";
import { db, dbClient } from "~/lib/db";
import {
  createDurableIngestionRepository,
  type CommitLeaseStatus,
} from "./durable-ingestion-repository";
import { parseAcceptedSources } from "./durable-run-state";
import type {
  DurableIngestionResult,
  DurableIngestionWakeupResult,
  DurableReconciliationBatchResult,
  DurableIngestionStart,
  DurableSourceChunkDeferral,
  DurableSourceChunkResult,
} from "./durable-ingestion-types";
import { ProviderChunkClock } from "./provider-chunk-clock";
import {
  getDurableSourceDefinition,
  type DurableCursorFor,
  type DurableSourceCursor,
  type DurableIngestionSource,
} from "./durable-source";
import { reconcileDurableIngestionRun } from "./durable-reconciliation";
import { validateDurableSourceRuns } from "./durable-source-validation";
import { CrawlTraffic, crawlTraffic } from "./crawl-traffic";
import { observeCrawlHttp } from "./crawl-http-observer";
import { deliverCrawlEvidence } from "./crawl-evidence-delivery";
import {
  saveUrgiisChunk,
  urgiisOrdinaryConfig,
  type UrgiisRun,
} from "./urgiis-ordinary";
import { fetchDurableSourceChunk } from "./durable-source-fetch";
import { IngestionDay } from "./ingestion-day";
import type { IngestionPassPlan } from "./ingestion-pass-orchestrator";
import { IngestionPause } from "~/server/source-control/ingestion-pause";
import {
  PublicationModeFlag,
  PublicationModeUnavailable,
} from "./publication-mode-flag";
import {
  SearchPublicationFlag,
  type SearchPublicationMode,
} from "./search-publication-flag";
import { IngestionSnapshotStore } from "./ingestion-snapshot-store";
import { ingestionPassPlan } from "./ingestion-pass-plan";
import { StartingMark } from "./run-workflow-starts";
import { BetterStackProviders } from "./better-stack-providers";
import { reportUrgiisCensusProgress } from "./urgiis-progress";

export type {
  DurableIngestionResult,
  DurableIngestionWakeupResult,
  DurableReconciliationBatchResult,
  DurableSourceChunkDeferral,
  DurableSourceChunkResult,
  InitializeDurableIngestionResult,
} from "./durable-ingestion-types";

const BETTER_STACK_STATUS_PAGE_ID = 239393;
const betterStackProviders = BetterStackProviders.parse(
  env.BETTERSTACK_PROVIDERS,
);
const snapshotStore = IngestionSnapshotStore.vercelBlob(
  env.BLOB_READ_WRITE_TOKEN,
);
const repository = createDurableIngestionRepository(
  db,
  dbClient,
  snapshotStore,
);

export async function initializeDurableIngestion(
  runId: string,
): Promise<DurableIngestionStart> {
  const result = await repository.initialize(
    runId,
    IngestionPause.enabledSources,
  );
  if (result.status !== "started") return result;
  return {
    status: "started",
    runId: result.runId,
    initialCursors: result.sources.map(
      (source) => getDurableSourceDefinition(source).initialCursor,
    ),
  };
}

export async function prepareDurableIngestionWakeup(
  now = new Date(),
): Promise<DurableIngestionWakeupResult> {
  const sources = await IngestionPause.enabledSources();
  return repository.prepareWakeup(now, sources);
}

export function startManualDurableIngestionRun(source: DurableIngestionSource) {
  if (source === "urgiis" || source === "army" || source === "partsgalore") {
    const days =
      source === "army"
        ? armyEnrollments().map(({ day }) => day)
        : source === "partsgalore"
          ? partsGaloreScheduledDays()
          : [urgiisOrdinaryConfig()?.day];
    const now = new Date();
    if (
      days.includes(IngestionDay.key(now)) ||
      days.includes(now.toISOString().slice(0, 10))
    )
      throw new Error(
        `The scheduled ${source} run owns today's enrolled yards. Wait for its ordinary run to finish and the observation day to close.`,
      );
  }
  return repository.startManualRun(source);
}

/** Plans the day's pass; a pass for an earlier day has expired. */
export async function prepareIngestionPass(
  day: string,
): Promise<IngestionPassPlan> {
  const now = new Date();
  if (IngestionDay.key(now) !== day) return { status: "expired" };
  return ingestionPassPlan(await prepareDurableIngestionWakeup(now));
}

export function listNextDurableIngestionCommitWaiters(): Promise<string[]> {
  return repository.listNextCommitWaiters();
}

export function getDurableIngestionCommitLeaseStatus(): Promise<CommitLeaseStatus> {
  return repository.getCommitLeaseStatus();
}

export function getAttachedIngestionWorkflowRuns(
  runIds: readonly string[],
): Promise<Map<string, string>> {
  return repository.getAttachedWorkflowRuns(runIds);
}

export function claimDurableIngestionCommit(
  runId: string,
): Promise<"claimed" | "busy" | "stopped"> {
  return repository.claimCommit(runId);
}

export function swapDurableIngestionWorkflowRun(
  runId: string,
  from: string | null,
  to: string | null,
): Promise<boolean> {
  return repository.swapWorkflowRun(runId, from, to);
}

export function detachDurableIngestionWorkflow(
  runId: string,
  workflowRunId: string,
): Promise<void> {
  return repository.detachWorkflowRun(runId, workflowRunId);
}

export function attachDurableIngestionWorkflow(
  runId: string,
  workflowRunId: string,
): Promise<void> {
  return repository.attachWorkflowRun(runId, workflowRunId);
}

async function fetchWithCrawlEvidence<Source extends DurableIngestionSource>(
  cursor: DurableCursorFor<Source>,
  step?: BristolStep,
  row52Run?: Row52Run,
  urgiisRun?: UrgiisRun,
  catalogDeliveryPrefix?: DeliveryPrefix,
) {
  const fetchChunk = async () => {
    const sourceCursor: DurableSourceCursor = cursor;
    if (
      sourceCursor.source === "pullnsave" &&
      step &&
      pullNSaveCaptureEnabled()
    ) {
      const { value, receipt } = await capturePullNSaveChunk(
        sourceCursor.page,
        () => fetchDurableSourceChunk(cursor, row52Run, step, urgiisRun),
      );
      return receipt ? { ...value, pullNSaveReceipt: receipt } : value;
    }
    if (cursor.source !== "chesterfield" || !step)
      return fetchDurableSourceChunk(cursor, row52Run, step, urgiisRun);
    const ports = configuredChesterfieldArchive(
      step.runId,
      env.BLOB_READ_WRITE_TOKEN,
    );
    if (!ports)
      return fetchDurableSourceChunk(cursor, row52Run, step, urgiisRun);
    const { value, receipt } = await captureChesterfieldChunk(
      step,
      wireHash(JSON.stringify(cursor)),
      ports,
      () => fetchDurableSourceChunk(cursor, row52Run, step, urgiisRun),
    );
    return receipt ? { ...value, chesterfieldReceipt: receipt } : value;
  };
  const url = env.CRAWL_EVIDENCE_URL;
  const key = env.CRAWL_EVIDENCE_KEY;
  if (urgiisRun && (!url || !key))
    throw new Error(
      "URG ordinary ownership requires the independent Vercel crawl traffic collector.",
    );
  if (!url && !key) return fetchChunk();
  if (!url || !key) {
    console.error(
      "Crawl evidence configuration is incomplete. Set both CRAWL_EVIDENCE_URL and CRAWL_EVIDENCE_KEY before measuring request rates.",
    );
    return fetchChunk();
  }
  observeCrawlHttp();
  const traffic = new CrawlTraffic();
  let fetched;
  let reports;
  try {
    fetched = await crawlTraffic.run(traffic, fetchChunk);
  } finally {
    const prefix =
      catalogDeliveryPrefix ?? sourceDeliveryPrefixes.get(cursor.source);
    const record =
      step && prefix
        ? bristolDeliveryWriter(
            step,
            env.BLOB_READ_WRITE_TOKEN,
            undefined,
            cursor.source === "alshned" &&
              process.env.VERCEL_ENV === "production" &&
              process.env.VERCEL === "1"
              ? scheduleBristolMirror
              : undefined,
            prefix,
          )
        : undefined;
    reports = await deliverCrawlEvidence(
      { url, key },
      cursor.source,
      traffic.rows(),
      fetch,
      record,
    );
  }
  if (urgiisRun && fetched.urgiisChunk && reports)
    fetched.urgiisReceipt = await saveUrgiisChunk(urgiisRun, {
      ...fetched.urgiisChunk,
      reportIds: reports,
    });
  return fetched;
}

export async function runDurableSourceChunk<
  Source extends DurableIngestionSource,
>(params: {
  runId: string;
  cursor: DurableCursorFor<Source>;
  deliveryStep?: BristolStep;
  /** Whether the run may fetch from `cursor`'s hosts; absent, it always may. */
  mayFetch?: (cursor: DurableCursorFor<Source>) => boolean;
}): Promise<
  | DurableSourceChunkResult<Source>
  | DurableSourceChunkDeferral<Source>
  | { status: "unadmitted"; cursor: DurableCursorFor<Source> }
> {
  const checkpoint = await repository.getCheckpoint({
    runId: params.runId,
    requestedCursor: params.cursor,
  });
  if (checkpoint) return checkpoint;
  installCrawlOriginGuard();
  // A resumed run may stand at hosts the pass did not admit it for.
  if (params.mayFetch && !params.mayFetch(params.cursor))
    return { status: "unadmitted", cursor: params.cursor };

  const row52Run =
    params.cursor.source === "row52" && row52CaptureConfig()
      ? {
          runId: params.runId,
          day: (await repository.getRun(params.runId)).startedAt
            .toISOString()
            .slice(0, 10),
        }
      : undefined;
  const config =
    params.cursor.source === "urgiis" ? urgiisOrdinaryConfig() : null;
  const scheduled = config ? await repository.getRun(params.runId) : null;
  if (
    config &&
    (scheduled?.scheduleKey === config.day ||
      new Date().toISOString().slice(0, 10) === config.day) &&
    (scheduled?.source !== "urgiis" || scheduled.scheduleKey !== config.day)
  )
    throw new Error(
      "URG ordinary receipts require a scheduled single-source run.",
    );
  const urgiisRun =
    config && scheduled?.scheduleKey === config.day
      ? { ...config, runId: params.runId, schedule: scheduled.scheduleKey }
      : undefined;
  const enrollments = params.cursor.source === "army" ? armyEnrollments() : [];
  const armyRun = enrollments.length
    ? await repository.getRun(params.runId)
    : null;
  const armyOwner =
    enrollments.find(({ day }) => day === armyRun?.scheduleKey) ??
    enrollments.find(
      ({ day }) => day === new Date().toISOString().slice(0, 10),
    );
  const army =
    armyRun && armyOwner
      ? armyOrdinaryCapture(
          armyOwner.day,
          armyRun,
          params.deliveryStep,
          env.BLOB_READ_WRITE_TOKEN,
          armyOwner.trigger,
        )
      : null;
  const partsDays =
    params.cursor.source === "partsgalore" ? partsGaloreScheduledDays() : [];
  const partsRun = partsDays.length
    ? await repository.getRun(params.runId)
    : null;
  const partsDay =
    partsDays.find((day) => day === partsRun?.scheduleKey) ??
    partsDays.find((day) => day === new Date().toISOString().slice(0, 10));
  if (partsDay && !partsRun)
    throw Error(
      "The scheduled Parts Galore ledger run is missing. Hold recovery.",
    );
  const parts =
    partsDay && partsRun
      ? partsGaloreRecovery(
          partsDay,
          partsRun,
          params.deliveryStep,
          env.BLOB_READ_WRITE_TOKEN,
        )
      : null;
  if ((army || parts) && (!env.CRAWL_EVIDENCE_URL || !env.CRAWL_EVIDENCE_KEY))
    throw Error(
      "Catalog handoff requires the ordinary traffic collector. Restore its credentials before resuming.",
    );
  const fetchExisting = () =>
    fetchWithCrawlEvidence(
      params.cursor,
      params.deliveryStep,
      row52Run,
      urgiisRun,
      army ? armyDeliveryPrefix : parts ? partsGaloreDeliveryPrefix : undefined,
    );
  const fetchChunk = async () => {
    const cursor: DurableSourceCursor = params.cursor;
    const day =
      cursor.source === "wrenchapart" && process.env.VERCEL_ENV === "production"
        ? wrenchApartCaptureDay()
        : undefined;
    if (!day || cursor.source !== "wrenchapart") return fetchExisting();
    const { value, receipt } = await captureWrenchApartChunk(
      { day, runId: params.runId, afterLocationId: cursor.afterLocationId },
      (archive) => retainWrenchApartChunk(archive, env.BLOB_READ_WRITE_TOKEN),
      fetchExisting,
    );
    return receipt ? { ...value, wrenchApartReceipt: receipt } : value;
  };
  let sealPypChunk: SealPypChunk | undefined;
  const capture = async () => {
    const key = env.PYP_NATIVE_ARCHIVE_KEY;
    if (params.cursor.source !== "pyp" || !key) return fetchChunk();
    const captureDay = await pypNativeCaptureDay(() =>
      repository.getRun(params.runId),
    );
    if (!captureDay) return fetchChunk();
    const collector = collectPypNative(
      params.runId,
      captureDay,
      pypArchiveWriter(key, params.runId),
    );
    const observed = await observePypNativeChunk(collector.capture, fetchChunk);
    if (observed.complete) sealPypChunk = collector.seal;
    return observed.value;
  };
  const ordinary =
    army ??
    parts ??
    configuredProviderReceipts(
      params.cursor.source,
      params.runId,
      params.deliveryStep,
      env.BLOB_READ_WRITE_TOKEN,
    );
  const observedCursor: DurableSourceCursor = params.cursor;
  const ario =
    observedCursor.source === "autorecycler"
      ? configuredArioOrdinaryCapture(
          params.deliveryStep,
          params.runId,
          observedCursor,
          env.BLOB_READ_WRITE_TOKEN,
        )
      : null;
  const observer = ordinary ?? ario;
  const handoffConfig =
    env.CLOUDFLARE_INGESTION_HANDOFF_URL && env.CLOUDFLARE_INGESTION_HANDOFF_KEY
      ? {
          url: env.CLOUDFLARE_INGESTION_HANDOFF_URL,
          key: env.CLOUDFLARE_INGESTION_HANDOFF_KEY,
        }
      : null;
  const handoffDay = new Date().toISOString().slice(0, 10);
  const handoffChunk = !observer
    ? await tryReadCloudflareHandoff({
        cursor: params.cursor,
        day: handoffDay,
        config: handoffConfig,
      })
    : null;
  const fetchObserved = observer ? () => observer.run(capture) : capture;
  const fetched =
    handoffChunk ??
    (await fetchObserved().catch(async (error: unknown) => {
      const deferral = ProviderChunkClock.deferralOf(error);
      if (deferral)
        return {
          status: "deferred" as const,
          cursor: params.cursor,
          message: `${params.cursor.source}: ${ProviderChunkClock.deferredChunkMessage(deferral)}`,
          cooldown: ProviderChunkClock.cooldownOf(deferral),
        };
      const rejection = validationRejectionKind(error);
      if (rejection === null) throw error;
      return repository.markSourceFailed({
        runId: params.runId,
        source: params.cursor.source,
        message:
          error instanceof Error
            ? error.message
            : typeof error === "object" &&
                error !== null &&
                "message" in error &&
                typeof error.message === "string"
              ? error.message
              : "Provider validation rejected the frozen crawl; inspect the saved source evidence before retrying.",
        // A transient rejection fails the source like any failure, so it
        // retries after the usual delay; a deterministic one ends its day.
        validationRejected: rejection === "deterministic",
      });
    }));
  if (!("vehicles" in fetched)) return fetched;
  const next: DurableSourceCursor = fetched.cursor;
  const result = await repository.checkpointChunk({
    runId: params.runId,
    requestedCursor: params.cursor,
    fetched: fetched.pausedWait
      ? {
          ...fetched,
          pausedWait: {
            ...fetched.pausedWait,
            message: `${params.cursor.source}: ${fetched.pausedWait.message}`,
          },
        }
      : fetched,
    sealPypChunk,
    recordOrdinaryCheckpoint:
      ario && next.source === "autorecycler"
        ? (checkpoint) =>
            ario.checkpoint(
              checkpoint,
              next,
              fetched.checkpointState,
              fetched.vehicles,
            )
        : ordinary?.checkpoint,
  });
  if (process.env.VERCEL_ENV === "production") {
    try {
      await reportUrgiisCensusProgress({
        database: db,
        runId: params.runId,
        before: params.cursor,
        result,
        ping: () =>
          BetterStackProviders.progress({
            providers: betterStackProviders,
            source: "urgiis",
          }),
      });
    } catch (error) {
      console.error(
        "Could not report URG cold census progress; the saved checkpoint is preserved",
        error,
      );
    }
  }
  return result;
}

export function markDurableSourceFailed<
  Source extends DurableIngestionSource,
>(params: {
  runId: string;
  source: Source;
  message: string;
}): Promise<DurableSourceChunkResult<Source>> {
  return repository.markSourceFailed(params);
}

export async function reconcileDurableIngestion(
  runId: string,
): Promise<DurableReconciliationBatchResult> {
  let searchPublication: SearchPublicationMode;
  try {
    searchPublication = await SearchPublicationFlag.publication();
  } catch (error) {
    if (!(error instanceof PublicationModeUnavailable)) throw error;
    console.warn(`[Ingestion] Run ${runId}: ${error.message}`);
    return { status: "mode_unavailable" };
  }
  // Readiness comes from Turso, not Algolia: a blocked or frozen index must
  // neither be queried here nor change the identities written to Turso.
  const makeAliasesReady =
    (await SearchIndexSchemaMarker.version(db, ALGOLIA_INDEX_NAME)) >=
    VIN_CANONICAL_SEARCH_SCHEMA_VERSION;
  const result = await reconcileDurableIngestionRun({
    runId,
    database: db,
    batchClient: dbClient,
    snapshotStore,
    searchPublication,
    canonicalize: makeAliasesReady
      ? (rows) => canonicalizeVinVehicles(db, rows)
      : (rows) => canonicalizeBackfilledVinVehicles(db, rows),
    budgetMs: 60_000,
  });
  if (
    result.status === "complete" &&
    result.result.counts.pullnsave > 0 &&
    pullNSaveCaptureEnabled()
  ) {
    try {
      await retainPublishedPullNSave(
        db,
        snapshotStore,
        runId,
        env.BLOB_READ_WRITE_TOKEN,
      );
    } catch {
      console.warn(
        `[Ingestion] Pull-N-Save archive unavailable for run ${runId}. Hold the rewrite publication pending complete winning receipts.`,
      );
    }
  }
  return result;
}

export function validateDurableIngestionSources(runId: string) {
  const wrenchApartDay =
    process.env.VERCEL_ENV === "production"
      ? wrenchApartConfiguredDay()
      : undefined;
  return validateDurableSourceRuns({
    runId,
    database: db,
    batchClient: dbClient,
    snapshotStore,
    retainWrenchApart: wrenchApartDay
      ? {
          day: wrenchApartDay,
          retain: (value) =>
            retainWrenchApartAccepted(value, env.BLOB_READ_WRITE_TOKEN),
        }
      : undefined,
    retainChesterfield:
      process.env.CHESTERFIELD_PASSIVE_CAPTURE === "true"
        ? (value) =>
            retainChesterfieldAccepted(value, env.BLOB_READ_WRITE_TOKEN)
        : undefined,
  });
}

export async function markDurableIngestionFailed(
  runId: string,
  message: string,
): Promise<void> {
  await persistDurableIngestionFailure(runId, message);
}

/** Whether an inactive run's temporary rebuild index is gone yet. */
export type RebuildCleanup = "done" | "deferred";

/**
 * Deletes an inactive run's temporary rebuild index without ever failing the
 * caller. A copy left behind (Algolia blocked or failing, or the run still
 * active) is removed when the next rebuild starts, or by the stale-rebuild
 * sweep.
 */
async function cleanupRunRebuildBestEffort(
  runId: string,
): Promise<RebuildCleanup> {
  try {
    const outcome = await cleanupInactiveRunRebuild({
      runId,
      database: db,
      algolia: getAlgoliaAdminClient(),
      indexName: ALGOLIA_INDEX_NAME,
    });
    return outcome === "deleted" ? "done" : "deferred";
  } catch (error) {
    console.error(
      `Could not delete ingestion run ${runId}'s temporary Algolia rebuild index. The run's Turso state is saved; the next rebuild's start or the stale-rebuild sweep deletes the copy.`,
      error,
    );
    return "deferred";
  }
}

/**
 * Records a run failure in Turso, then removes the copy of a run the failure
 * abandoned, best effort: an Algolia outage cannot stop failures from being
 * recorded.
 */
export async function persistDurableIngestionFailure(
  runId: string,
  message: string,
): Promise<void> {
  await repository.markRunFailed(runId, message);
  await cleanupRunRebuildBestEffort(runId);
}

/**
 * Shows a source run's outcome on its provider's public status row: an
 * accepted inventory publication pings its heartbeat and clears a delay
 * report, whether or not search has caught up; any other outcome reports the
 * provider delayed (yellow) while its last inventory stays up.
 */
export async function reportDurableProviderStatus(runId: string) {
  if (process.env.VERCEL_ENV !== "production") return;
  const run = await repository.getRun(runId);
  if (!isIngestionSource(run.source)) return;
  const published =
    run.inventoryPublishedAt !== null &&
    parseAcceptedSources(run.acceptedSources).includes(run.source);
  if (published && run.source === "urgiis") {
    try {
      const config = urgiisOrdinaryConfig();
      if (config && run.scheduleKey === config.day) {
        const source = (await repository.getSourceRuns(runId)).find(
          (row) => row.source === "urgiis",
        );
        if (!source) throw new Error("Missing URG source run");
        await retainUrgiisCompletion(run, source, snapshotStore, config.budget);
      }
    } catch (cause) {
      console.error(
        "Could not retain the accepted URG manifest for %s. Retry urgiis-published-digest.ts with --retain before the next publication.",
        runId,
        cause,
      );
    }
  }
  if (!env.BETTERSTACK_API_TOKEN) {
    throw new Error(
      "BETTERSTACK_API_TOKEN is required to report provider status in production. Set it to a Better Stack Uptime API token.",
    );
  }
  await BetterStackProviders.report({
    providers: betterStackProviders,
    apiToken: env.BETTERSTACK_API_TOKEN,
    statusPageId: BETTER_STACK_STATUS_PAGE_ID,
    source: run.source,
    state: published ? "published" : "retrying",
  });
}

export function cleanupDurableIngestionStateBatch(runId: string) {
  return repository.cleanupBatch(runId);
}

/**
 * Deletes leaked temporary rebuild indices at the end of a completed pass.
 * Run pruning moved to the daily ingestion-maintenance consumer; this sweep
 * stays here until the search projector owns it.
 */
export async function cleanupStaleDurableAlgoliaRebuilds(): Promise<void> {
  // Frozen search makes no Algolia request. Skipped runs create no temp
  // indices; the sweep resumes once the switch is off. Decoupled, the search
  // projector owns every search write, temp-index sweeps included; an
  // unreadable mode skips the sweep until the next pass.
  if ((await PublicationModeFlag.mode()) !== "inline") return;
  if ((await SearchPublicationFlag.mode()) === "skipped") return;
  await cleanupStaleRebuildIndices({
    database: db,
    algolia: getAlgoliaAdminClient(),
    indexName: ALGOLIA_INDEX_NAME,
  });
}

/**
 * How cancelling the run's Workflow went. Already finished: the Workflow had
 * already completed, failed or been cancelled, so Workflow answered the
 * cancel with a conflict and there was nothing left to stop.
 */
export type WorkflowCancellation =
  | "cancelled"
  | "already_finished"
  | "not_attached"
  | "failed";

/**
 * What an abandon did. Already ended: the run finished or was abandoned
 * before this request got to it, so nothing was cancelled or cleaned up.
 */
export type DurableIngestionAbandonment =
  | {
      status: "abandoned";
      abandoned: { runId: string; workflowRunId: string | null };
      workflowCancellation: WorkflowCancellation;
      /** Whether the run's temporary Algolia rebuild index is already gone. */
      rebuildCleanup: RebuildCleanup;
    }
  | { status: "already_ended"; runId: string; runStatus: string };

/**
 * Abandons a run in Turso, cancels its Workflow, then deletes its rebuild copy
 * best effort: an Algolia outage cannot turn a completed abandon into a
 * failure.
 */
export async function abandonDurableIngestion(params: {
  runId: string;
  force: boolean;
  cancelWorkflow: (workflowRunId: string) => Promise<void>;
}): Promise<DurableIngestionAbandonment> {
  const result = await repository.abandon(params.runId, params.force);
  if (result.status === "already_ended") {
    return {
      status: "already_ended",
      runId: params.runId,
      runStatus: result.runStatus,
    };
  }
  // A starting mark names no workflow yet, so there is nothing to cancel;
  // the workflow started next finds the run abandoned.
  const workflowRunId =
    result.workflowRunId !== null &&
    StartingMark.parse(result.workflowRunId) === null
      ? result.workflowRunId
      : null;
  let workflowCancellation: WorkflowCancellation = "not_attached";
  if (workflowRunId) {
    try {
      await params.cancelWorkflow(workflowRunId);
      workflowCancellation = "cancelled";
    } catch (error) {
      if (EntityConflictError.is(error)) {
        workflowCancellation = "already_finished";
        console.info(
          `Abandoned ingestion run ${params.runId}; its Workflow ${workflowRunId} had already finished, so there was nothing to cancel (${error.message}).`,
        );
      } else {
        workflowCancellation = "failed";
        console.error(
          `Abandoned ingestion run ${params.runId}, but cancelling its Workflow ${workflowRunId} failed. The run stays abandoned in Turso; cancel the Workflow by hand if it is still running.`,
          error,
        );
      }
    }
  }
  return {
    status: "abandoned",
    abandoned: { runId: params.runId, workflowRunId },
    workflowCancellation,
    rebuildCleanup: await cleanupRunRebuildBestEffort(params.runId),
  };
}

export const compactDurableWorkflowCursor = <
  Source extends DurableIngestionSource,
>(
  runId: string,
  cursor: DurableCursorFor<Source>,
) => repository.workflowCursor(runId, cursor);
export const resolveDurableWorkflowCursor = <
  Source extends DurableIngestionSource,
>(
  runId: string,
  cursor: DurableWorkflowCursor<Source>,
) => repository.resolveWorkflowCursor(runId, cursor);
