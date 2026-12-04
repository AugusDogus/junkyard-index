import { partsGaloreScheduledDays } from "~/server/ingestion/partsgalore-selection";
import { armyEnrollments } from "~/server/ingestion/army-ordinary-selection";
import { arioOrdinaryCaptureEnabled } from "~/server/ingestion/autorecycler-ordinary-retention";
import { providerReceiptEnabled } from "~/server/ingestion/ordinary-provider-receipt-store";
import { pickapartvaCaptureEnabled } from "~/server/ingestion/pickapartva-observation";
import { pullNSaveCaptureEnabled } from "~/server/ingestion/pullnsave-ordinary-archive";
import {
  observePypStep,
  pypReceiptSelection,
  savePypStep,
} from "~/server/ingestion/pyp-field-step";
import { observePullapartStep } from "~/server/ingestion/pullapart-wire-census";
import { savePullapartCensus } from "~/server/ingestion/pullapart-census-store";
import type { DurableWorkflowCursor } from "~/server/ingestion/durable-workflow-cursor";
import { warmVinCacheBatch } from "~/server/ingestion/vin-cache-warmer";
import type { VinCachePassState } from "~/server/ingestion/vin-cache-pass";
import { FatalError, getStepMetadata } from "workflow";
import { formatError, throwRetryableStepError } from "./step-errors";
import { resumeHook } from "workflow/api";
import { expireInventoryCaches } from "~/lib/inventory-cache-expiry";
import { YardSummaryStore } from "~/server/yard-summary-store";
import { db } from "~/lib/db";
import { caltonCaptureEnabled } from "~/server/ingestion/calton-ordinary-retention";
import { SearchPublicationFlag } from "~/server/ingestion/search-publication-flag";
import * as Sentry from "@sentry/nextjs";
import {
  runDailySearchAlertCheckBatch,
  touchDailySearchAlertCheck,
} from "~/server/alerts/search-alert-check-runtime";
import { runDurableAlgoliaProjectionBatch } from "~/server/ingestion/algolia-projector";
import {
  cleanupDurableIngestionStateBatch,
  compactDurableWorkflowCursor,
  resolveDurableWorkflowCursor,
  cleanupStaleDurableAlgoliaRebuilds,
  attachDurableIngestionWorkflow,
  detachDurableIngestionWorkflow,
  claimDurableIngestionCommit,
  listNextDurableIngestionCommitWaiters,
  prepareIngestionPass,
  initializeDurableIngestion,
  markDurableSourceFailed,
  persistDurableIngestionFailure,
  reconcileDurableIngestion,
  reportDurableProviderStatus,
  runDurableSourceChunk,
  validateDurableIngestionSources,
} from "~/server/ingestion/durable-ingestion";
import {
  durableSourceChunkProgressError,
  type DurableIngestionSource,
  type DurableSourceCursor,
} from "~/server/ingestion/durable-source";
import {
  finalizeSearchIndexMigration,
  initializeSearchIndexMigration,
  migrateSearchIndexBatch,
  SearchIndexMigrationValidationError,
  type SearchIndexMigrationState,
} from "~/server/ingestion/search-index-migration";
import type { IngestionRunReport } from "~/server/ingestion/ingestion-pass-orchestrator";
import { IngestionTokens } from "./ingestion-tokens";
import { deliverPassReport } from "./pass-report-delivery";
import { SourceHostClaims } from "~/server/ingestion/source-host-claims";
import { HostClaims } from "~/server/ingestion/host-claims";
import {
  recordDurableRunFailure,
  recordDurableSourceRejections,
  recordUrgiisBlockedTenant,
} from "./vehicle-observability";

export async function initializeDurableIngestionStep(runId: string) {
  "use step";

  console.info("[Workflow] Initializing vehicle ingestion", { runId });
  try {
    const result = await initializeDurableIngestion(runId);
    if (result.status !== "started") return result;
    return {
      ...result,
      initialCursors: await Promise.all(
        result.initialCursors.map((cursor) =>
          compactDurableWorkflowCursor(runId, cursor),
        ),
      ),
    };
  } catch (error) {
    throwRetryableStepError("Vehicle ingestion initialization", error);
  }
}
initializeDurableIngestionStep.maxRetries = 2;

export async function prepareIngestionPassStep(day: string) {
  "use step";

  try {
    return await prepareIngestionPass(day);
  } catch (error) {
    throwRetryableStepError(`Plan ingestion pass ${day}`, error);
  }
}
prepareIngestionPassStep.maxRetries = 2;

/** Reports a source run that fetched, stopped or yielded to the current
 * day's pass, if one is listening (see `deliverPassReport`). */
export async function reportIngestionRunStep(
  report: Extract<IngestionRunReport, { runId: string }>,
) {
  "use step";

  try {
    const delivery = await deliverPassReport({
      report,
      now: new Date(),
      resume: resumeHook,
    });
    if (delivery === "no_pass")
      console.warn(
        `[Workflow] No ingestion pass is listening for run ${report.runId}'s report; the next pass plans the run from its database state.`,
      );
  } catch (error) {
    throwRetryableStepError(`Report run ${report.runId} to its pass`, error);
  }
}
reportIngestionRunStep.maxRetries = 3;

/** Detaches a run's workflow before it hands its shared hosts back, so the
 * pass starts the run again once the hosts its next chunk needs are free. */
export async function detachDurableIngestionWorkflowStep(
  runId: string,
  workflowRunId: string,
) {
  "use step";

  try {
    await detachDurableIngestionWorkflow(runId, workflowRunId);
  } catch (error) {
    throwRetryableStepError("Detach durable ingestion workflow", error);
  }
}
detachDurableIngestionWorkflowStep.maxRetries = 2;

/** Wakes the runs next in line for the shared commit after it is released. */
export async function signalCommitWaitersStep() {
  "use step";

  let waiters: string[];
  try {
    waiters = await listNextDurableIngestionCommitWaiters();
  } catch (error) {
    throwRetryableStepError("List next ingestion commit waiters", error);
  }
  await Promise.all(
    waiters.map((runId) =>
      // A waiter that has not registered its hook rechecks on its own timer.
      resumeHook(IngestionTokens.commitTurn(runId), null).catch(
        () => undefined,
      ),
    ),
  );
}
signalCommitWaitersStep.maxRetries = 2;

export async function claimDurableIngestionCommitStep(runId: string) {
  "use step";

  try {
    return await claimDurableIngestionCommit(runId);
  } catch (error) {
    throwRetryableStepError("Claim durable ingestion commit", error);
  }
}
claimDurableIngestionCommitStep.maxRetries = 2;

export async function attachDurableIngestionWorkflowStep(
  runId: string,
  workflowRunId: string,
) {
  "use step";

  try {
    await attachDurableIngestionWorkflow(runId, workflowRunId);
  } catch (error) {
    throwRetryableStepError("Attach durable ingestion workflow", error);
  }
}
attachDurableIngestionWorkflowStep.maxRetries = 2;

export async function validateDurableIngestionSourcesStep(runId: string) {
  "use step";

  try {
    return await recordDurableSourceRejections({
      runId,
      validate: () => validateDurableIngestionSources(runId),
    });
  } catch (error) {
    throwRetryableStepError("Validate durable ingestion sources", error);
  }
}
validateDurableIngestionSourcesStep.maxRetries = 2;

export async function runDurableSourceChunkStep<
  Source extends DurableIngestionSource,
>(runId: string, cursor: DurableWorkflowCursor<Source>, admitted?: HostClaims) {
  "use step";

  console.info("[Workflow] Starting source chunk", {
    runId,
    source: cursor.source,
  });
  const requestedCursor = await resolveDurableWorkflowCursor(runId, cursor);
  const step =
    ((cursor.source === "partsgalore" &&
      partsGaloreScheduledDays().length > 0) ||
      (cursor.source === "army" && armyEnrollments().length > 0) ||
      (cursor.source === "autorecycler" && arioOrdinaryCaptureEnabled()) ||
      (cursor.source === "calton" && caltonCaptureEnabled()) ||
      (cursor.source === "pullnsave" && pullNSaveCaptureEnabled()) ||
      (cursor.source === "pickapartva" && pickapartvaCaptureEnabled()) ||
      cursor.source === "alshned" ||
      (cursor.source === "hollanderstores" &&
        !!process.env.HOLLANDER_NATIVE_YARDS) ||
      (cursor.source === "chesterfield" &&
        process.env.CHESTERFIELD_PASSIVE_CAPTURE === "true") ||
      (cursor.source === "chasencars" &&
        process.env.TULSA_CRAWL_TIMING === "true") ||
      providerReceiptEnabled(cursor.source)) &&
    process.env.VERCEL_ENV === "production"
      ? getStepMetadata()
      : undefined;
  const runChunk = () =>
    runDurableSourceChunk<Source>({
      runId,
      cursor: requestedCursor,
      ...(step
        ? {
            deliveryStep: { runId, stepId: step.stepId, attempt: step.attempt },
          }
        : {}),
      ...(admitted
        ? {
            mayFetch: (at: DurableSourceCursor) =>
              HostClaims.covers(admitted, SourceHostClaims.ofCursor(at)),
          }
        : {}),
    });
  const sourceCursor: DurableSourceCursor = requestedCursor;
  const papCursor = sourceCursor.source === "pullapart" ? sourceCursor : null;
  const capture =
    process.env.VERCEL_ENV === "production" &&
    process.env.PULLAPART_CENSUS_DAY ===
      new Date().toISOString().slice(0, 10) &&
    papCursor;
  const pypReceipt = cursor.source === "pyp" ? pypReceiptSelection() : null;
  const result = await (
    pypReceipt
      ? observePypStep(
          runChunk,
          (census) => {
            const { stepId, attempt } = getStepMetadata();
            return savePypStep(
              pypReceipt.day,
              { runId, stepId, attempt },
              census,
            );
          },
          pypReceipt.passive,
        )
      : capture
        ? observePullapartStep(runChunk, (census) => {
            const { stepId, attempt } = getStepMetadata();
            return savePullapartCensus(
              {
                runId,
                stepId,
                attempt,
                locationId: capture.locationId,
                makeId: capture.makeId,
              },
              census,
            );
          })
        : runChunk()
  ).catch((error: unknown) => {
    try {
      Sentry.logger.warn("Vehicle ingestion source attempt failed", {
        runId,
        source: cursor.source,
        attempt: getStepMetadata().attempt,
        error: formatError(error).slice(0, 500),
      });
    } catch (reportError) {
      console.error("Failed to report vehicle source retry", reportError);
    }
    return throwRetryableStepError(
      `Vehicle source chunk ${cursor.source}`,
      error,
      `Cursor: ${JSON.stringify(cursor)}`,
    );
  });
  if (result.status === "deferred") {
    // Nothing was checkpointed; the source workflow retries this cursor.
    console.warn("[Workflow] Deferred source chunk", {
      runId,
      source: cursor.source,
      message: result.message,
    });
    return { ...result, cursor };
  }
  if (result.status === "unadmitted") {
    // Nothing was fetched: the run hands its claims back and waits for the
    // pass to admit it for these hosts.
    console.info(
      "[Workflow] Source chunk needs hosts it was not admitted for",
      {
        runId,
        source: cursor.source,
      },
    );
    return {
      cursor,
      status: "paused" as const,
      count: 0,
      pagesProcessed: 0,
      errors: [],
      needsClaims: SourceHostClaims.ofCursor(result.cursor),
    };
  }
  recordUrgiisBlockedTenant({
    runId,
    before: requestedCursor,
    after: result.cursor,
  });
  console.info("[Workflow] Completed source chunk", {
    source: result.cursor.source,
    status: result.status,
    count: result.count,
  });
  const progressError = durableSourceChunkProgressError(
    requestedCursor,
    result,
  );
  if (progressError) throw new FatalError(progressError);
  // Also after a stored checkpoint a resumed workflow replayed: the pass
  // admitted the run for where that checkpoint stands.
  const needsClaims =
    admitted && result.status === "paused"
      ? SourceHostClaims.handBack(
          result.cursor.source,
          admitted,
          SourceHostClaims.tenantsDone(result.cursor),
        )
      : null;
  return {
    ...result,
    cursor: await compactDurableWorkflowCursor(runId, result.cursor),
    ...(needsClaims ? { needsClaims } : {}),
  };
}
runDurableSourceChunkStep.maxRetries = 2;

export async function markDurableSourceFailedStep<
  Source extends DurableIngestionSource,
>(runId: string, source: Source, message: string) {
  "use step";

  try {
    const result = await markDurableSourceFailed({ runId, source, message });
    return {
      ...result,
      cursor: await compactDurableWorkflowCursor(runId, result.cursor),
    };
  } catch (error) {
    throwRetryableStepError(`Mark vehicle source ${source} failed`, error);
  }
}
markDurableSourceFailedStep.maxRetries = 2;

export async function reconcileDurableIngestionStep(runId: string) {
  "use step";

  console.info("[Workflow] Starting durable ingestion reconciliation", {
    runId,
  });
  try {
    const result = await reconcileDurableIngestion(runId);
    console.info("[Workflow] Durable ingestion reconciliation progress", {
      runId,
      status: result.status,
    });
    return result;
  } catch (error) {
    throwRetryableStepError("Durable ingestion reconciliation", error);
  }
}
reconcileDurableIngestionStep.maxRetries = 2;

export async function markDurableIngestionFailedStep(
  runId: string,
  message: string,
) {
  "use step";

  try {
    await recordDurableRunFailure({
      runId,
      message,
      markFailed: () => persistDurableIngestionFailure(runId, message),
    });
  } catch (error) {
    throwRetryableStepError("Mark durable ingestion failed", error);
  }
}
markDurableIngestionFailedStep.maxRetries = 2;

export async function cleanupStaleDurableAlgoliaRebuildsStep() {
  "use step";

  try {
    await cleanupStaleDurableAlgoliaRebuilds();
  } catch (error) {
    throwRetryableStepError("Cleanup stale Algolia rebuild indices", error);
  }
}
cleanupStaleDurableAlgoliaRebuildsStep.maxRetries = 2;

export async function runAlgoliaProjectorStep(runId: string) {
  "use step";

  console.info("[Workflow] Starting Algolia projector");
  try {
    const result = await runDurableAlgoliaProjectionBatch(runId, {
      configureIndex: process.env.ALGOLIA_CONFIGURE_ON_INGEST === "1",
    });
    console.info("[Workflow] Algolia projector progress", { runId, result });
    return result;
  } catch (error) {
    throwRetryableStepError("Algolia projector", error);
  }
}
runAlgoliaProjectorStep.maxRetries = 2;

export async function runSearchAlertCheckBatchStep(day: string) {
  "use step";

  try {
    const result = await runDailySearchAlertCheckBatch(day);
    console.info("[Workflow] Saved search alert check progress", {
      day,
      result,
    });
    return result;
  } catch (error) {
    throwRetryableStepError(
      `Saved search alert check for ${day} (its cursor and every saved search's alert window are preserved for the next attempt)`,
      error,
    );
  }
}
runSearchAlertCheckBatchStep.maxRetries = 2;

/**
 * Heartbeats the day's check while its batch waits for the search writer.
 * A failed heartbeat only lets delivery stop holding earlier intents sooner,
 * as a stale check does, so the wait continues.
 */
export async function touchSearchAlertCheckStep(day: string) {
  "use step";

  try {
    await touchDailySearchAlertCheck(day);
  } catch (error) {
    console.warn(
      `[Workflow] Could not record that the ${day} alert check is waiting for the search writer; earlier intents may be delivered before its digest: ${formatError(error)}`,
    );
  }
}
touchSearchAlertCheckStep.maxRetries = 0;

/** Updates the provider's status page row; never fails the run. */
export async function reportProviderStatusStep(runId: string) {
  "use step";

  try {
    await reportDurableProviderStatus(runId);
  } catch (error) {
    console.error(
      `[Workflow] Could not update the status page for run ${runId}; the ingestion result is unaffected: ${formatError(error)}`,
    );
  }
}

export async function cleanupDurableIngestionStateBatchStep(runId: string) {
  "use step";

  try {
    return await cleanupDurableIngestionStateBatch(runId);
  } catch (error) {
    throwRetryableStepError("Cleanup durable ingestion state batch", error);
  }
}
cleanupDurableIngestionStateBatchStep.maxRetries = 2;

export async function initializeSearchIndexMigrationStep(force = false) {
  "use step";

  console.info("[Workflow] Initializing search index schema migration");
  try {
    return await initializeSearchIndexMigration(force);
  } catch (error) {
    throwRetryableStepError("Initialize search index schema migration", error);
  }
}
initializeSearchIndexMigrationStep.maxRetries = 2;

/** Whether search publication is frozen (`skipped`) or inline. */
export async function searchPublicationModeStep() {
  "use step";

  return await SearchPublicationFlag.maintenance();
}

export async function warmVinCacheBatchStep(state: VinCachePassState) {
  "use step";

  // Enrichment is optional. Even a cache database error must leave publication
  // free to read existing identities and publish source fallbacks.
  try {
    return await warmVinCacheBatch(db, state);
  } catch (error) {
    console.warn(
      `[VIN cache] Decode pass stopped; publication uses cached identities or source names: ${formatError(error)}`,
    );
    return { status: "unavailable" as const, state };
  }
}
warmVinCacheBatchStep.maxRetries = 0;

export async function runSearchIndexMigrationBatchStep(
  state: SearchIndexMigrationState,
) {
  "use step";

  try {
    const result = await migrateSearchIndexBatch(state);
    console.info("[Workflow] Search index migration progress", {
      batchesProcessed: result.state.batchesProcessed,
      recordsProcessed: result.state.recordsProcessed,
      done: result.done,
    });
    return result;
  } catch (error) {
    throwRetryableStepError("Search index schema migration batch", error);
  }
}
runSearchIndexMigrationBatchStep.maxRetries = 2;

/**
 * Replaces the stored yard summaries and expires every inventory cache
 * after a search-index migration finished or stopped partway: its batches
 * rewrote identities on vehicles, which the summaries and caches name. A
 * failed fill still expires the caches; yards without a summary read their
 * vehicles until the next inventory refresh stores one.
 */
export async function expireInventoryAfterMigrationStep() {
  "use step";

  await YardSummaryStore.clear(db);
  try {
    await YardSummaryStore.fill(db, new Date());
  } catch (error) {
    console.error(
      "[Workflow] Could not store yard summaries after the search index migration; yard pages read each yard's vehicles until the next inventory refresh stores them. Vehicle data is unaffected, and the inventory caches are expired now.",
      error,
    );
  }
  expireInventoryCaches({ kind: "all" });
}

export async function finalizeSearchIndexMigrationStep(
  state: SearchIndexMigrationState,
) {
  "use step";

  try {
    const result = await finalizeSearchIndexMigration(state);
    console.info("[Workflow] Completed search index schema migration", result);
    return result;
  } catch (error) {
    if (error instanceof SearchIndexMigrationValidationError) {
      console.error(
        "[Workflow] Search index migration validation failed",
        error,
      );
      throw new FatalError(error.message);
    }
    throwRetryableStepError("Finalize search index schema migration", error);
  }
}
finalizeSearchIndexMigrationStep.maxRetries = 2;
