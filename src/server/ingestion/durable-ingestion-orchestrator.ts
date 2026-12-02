import type {
  DurableWorkflowCursor,
  DurableWorkflowChunkDeferral,
  DurableWorkflowChunkResult,
  DurableWorkflowStart,
} from "./durable-workflow-cursor";
import type {
  DurableIngestionResult,
  DurableReconciliationBatchResult,
  DurableSearchPublication,
} from "./durable-ingestion-types";
import type { DurableSourceValidationSummary } from "./durable-source-validation";
import type { HostClaims } from "./host-claims";
import type { DeferralWait } from "./provider-chunk-clock";
// Type-only: this module runs in the workflow sandbox, which cannot load
// provider cursor codecs. Steps own cursor construction and comparison.
import type { DurableIngestionSource } from "./durable-source";

/**
 * `admittedClaims`: the shared host claims the day's pass admitted the run
 * with. Each chunk is checked against them, and one that needs others ends
 * the fetch so the pass can admit them (`DurableWorkflowChunkResult.
 * needsClaims`). Absent for a run nothing admitted (a local run, or one
 * started without the pass), which keeps fetching.
 */
interface ClaimHandBack {
  admittedClaims?: HostClaims;
}

export interface DurableSourceOperations<
  Source extends DurableIngestionSource,
> extends ClaimHandBack {
  sleepUntil?: (time: number) => Promise<void>;
  runChunk: (
    runId: string,
    cursor: DurableWorkflowCursor<Source>,
    admitted?: HostClaims,
  ) => Promise<
    DurableWorkflowChunkResult<Source> | DurableWorkflowChunkDeferral<Source>
  >;
  markFailed: (
    runId: string,
    source: Source,
    message: string,
  ) => Promise<DurableWorkflowChunkResult<Source>>;
}

export interface DurableIngestionOperations extends ClaimHandBack {
  sleepUntil?: (time: number) => Promise<void>;
  runChunk: <Source extends DurableIngestionSource>(
    runId: string,
    cursor: DurableWorkflowCursor<Source>,
    admitted?: HostClaims,
  ) => Promise<
    DurableWorkflowChunkResult<Source> | DurableWorkflowChunkDeferral<Source>
  >;
  markFailed: <Source extends DurableIngestionSource>(
    runId: string,
    source: Source,
    message: string,
  ) => Promise<DurableWorkflowChunkResult<Source>>;
  initialize: (runId: string) => Promise<DurableWorkflowStart>;
  validateSources: (runId: string) => Promise<DurableSourceValidationSummary>;
  reconcile: (runId: string) => Promise<DurableReconciliationBatchResult>;
  markRunFailed: (runId: string, message: string) => Promise<void>;
  /**
   * Waits before retrying a step that could not read the publication mode.
   * The wait never counts toward abandoning the run.
   */
  waitForPublicationMode: () => Promise<void>;
}

export type DurableIngestionCompletion = {
  status: "completed";
  ingestion: DurableIngestionResult;
  search: DurableSearchPublication;
};

export type DurableIngestionExecution =
  | { status: "deduplicated"; activeRunId: string | null }
  | { status: "stopped" }
  | { status: "released" }
  | { status: "yielded"; claims: HostClaims }
  | DurableIngestionCompletion;

function formatError(error: unknown): string {
  const messages: string[] = [];
  const seen = new Set<unknown>();
  let current = error;
  // Workflow errors can cross a serialization boundary and lose their prototype.
  // Read only messages and causes, never stringify arbitrary provider payloads.
  while (!seen.has(current)) {
    seen.add(current);
    const message =
      typeof current === "string"
        ? current
        : typeof current === "object" &&
            current !== null &&
            "message" in current
          ? current.message
          : undefined;
    if (
      typeof message === "string" &&
      message.trim() &&
      !messages.some((existing) => existing.endsWith(message.trim()))
    ) {
      messages.push(message.trim());
    }
    if (
      typeof current !== "object" ||
      current === null ||
      !("cause" in current)
    )
      break;
    current = current.cause;
  }
  return messages.join(": ") || "Unknown ingestion error";
}

/** Pause before retrying a chunk deferred by a deep shared host queue, so the
 * source leaves the queue while it drains. */
export const DEFERRED_CHUNK_DELAY_MS = 5 * 60_000;
/** A source whose chunks keep deferring (no shared host turn, provider
 * capacity or credit refusal) for this long, with no chunk advancing in
 * between, fails instead of deferring again. Prior
 * inventory stays published and the source retries after its usual delay. */
export const DEFERRED_SOURCE_LIMIT_MS = 3 * 60 * 60_000;
/** The pause and limit for a deferral whose cause asks for none, including
 * results recorded before deferrals carried a cooldown. A refusal's client
 * sets its own (`ProviderRefusedDeferred`), such as iPull-uPull's hour. */
const DEFAULT_DEFERRAL_COOLDOWN: DeferralWait = {
  delayMs: DEFERRED_CHUNK_DELAY_MS,
  doubling: false,
  limitMs: DEFERRED_SOURCE_LIMIT_MS,
  retryAfterMs: 0,
};

export async function ingestDurableSource<
  Source extends DurableIngestionSource,
>(params: {
  runId: string;
  initialCursor: DurableWorkflowCursor<Source>;
  operations: DurableSourceOperations<NoInfer<Source>>;
}): Promise<DurableWorkflowChunkResult<Source>> {
  // Workflow step proxies serialize method receivers, including sibling callbacks.
  const { runChunk, markFailed, sleepUntil, admittedClaims } =
    params.operations;
  let cursor = params.initialCursor;
  const source = cursor.source;
  // Since the source last advanced: when it first deferred and the longest
  // limit any deferral asked for, which bounds a run whose deferral kinds
  // alternate. Since the cooldown last changed: when its deferrals began and
  // how many came in a row, so a refusal after an hour of turn deferrals
  // still gets its own limit and starts its doubling from the first pause.
  let deferredSince: number | null = null;
  let longestLimitMs = 0;
  let cooldownKey = "";
  let cooldownSince = 0;
  let deferrals = 0;
  try {
    while (true) {
      if (
        "retryAt" in cursor &&
        typeof cursor.retryAt === "number" &&
        cursor.retryAt > Date.now()
      ) {
        if (!sleepUntil)
          throw new Error(
            `Source ${source} needs a durable provider wait before its next chunk`,
          );
        await sleepUntil(cursor.retryAt);
      }
      const result = await runChunk(params.runId, cursor, admittedClaims);
      if (result.cursor.source !== source) {
        throw new Error(
          `Source ${source} returned a ${result.cursor.source} cursor`,
        );
      }
      if (result.status !== "deferred") {
        deferredSince = null;
        longestLimitMs = 0;
        cooldownKey = "";
        if (result.status !== "paused") return result;
        // The pass starts the run again from this checkpoint once the hosts
        // its next chunk needs are free.
        if (admittedClaims && result.needsClaims) return result;
        cursor = result.cursor;
      }
      // A deferred chunk waits before it is retried. So does the chunk after
      // one a refusal ended early, which would otherwise resend the refused
      // request at once; the chunk advanced, so its wait starts a fresh
      // no-advance window, as the first deferral of it.
      const paused = result.status !== "deferred";
      const wait = !paused
        ? {
            message: result.message,
            cooldown: result.cooldown ?? DEFAULT_DEFERRAL_COOLDOWN,
          }
        : (result.pausedWait ?? null);
      if (wait) {
        const { cooldown } = wait;
        const now = Date.now();
        deferredSince ??= now;
        longestLimitMs = Math.max(longestLimitMs, cooldown.limitMs);
        const key = `${cooldown.delayMs}/${cooldown.doubling}/${cooldown.limitMs}`;
        if (key !== cooldownKey) {
          cooldownKey = key;
          cooldownSince = now;
          deferrals = 0;
        }
        const waited = Math.round((now - deferredSince) / 60_000);
        const remainingMs =
          Math.min(
            cooldownSince + cooldown.limitMs,
            deferredSince + longestLimitMs,
          ) - now;
        if (remainingMs <= 0)
          throw new Error(
            `${wait.message} No chunk advanced for ${waited} minutes, so the source stopped retrying its deferred chunk. Prior inventory is preserved; the source retries after its usual delay. If this repeats, fix the deferral cause named above.`,
          );
        // A paused chunk advanced, and without its wait the next chunk would
        // resend at once, so a long Retry-After never stops the source here:
        // the wait ends at the limit and the next chunk's own refusal stops it.
        if (cooldown.retryAfterMs > remainingMs && !paused)
          throw new Error(
            `${wait.message} The provider asked to wait ${Math.round(cooldown.retryAfterMs / 60_000)} minutes, past this attempt's ${Math.round(cooldown.limitMs / 60_000)}-minute deferral limit (${waited} minutes used), so the source stopped instead of waiting. Prior inventory is preserved; the source retries after its usual delay.`,
          );
        if (!sleepUntil)
          throw new Error(
            `Source ${source} needs a durable wait before retrying a deferred chunk: ${wait.message}`,
          );
        // A doubled pause is cut short at the limit, so the last retry falls
        // on it; a deferred chunk's Retry-After is never cut short.
        const pauseMs = Math.min(
          cooldown.doubling
            ? cooldown.delayMs * 2 ** deferrals
            : cooldown.delayMs,
          remainingMs,
        );
        deferrals++;
        const waitMs = Math.max(pauseMs, cooldown.retryAfterMs);
        await sleepUntil(
          now + (paused ? Math.min(waitMs, remainingMs) : waitMs),
        );
      }
    }
  } catch (error) {
    return markFailed(
      params.runId,
      source,
      `${source} ingestion failed: ${formatError(error)}`,
    );
  }
}

/**
 * staged: the run waits for the commit with its accepted sources.
 * released: no source was accepted, so the run ended at validation without
 * waiting for the commit.
 * yielded: a source's next chunk needs `claims`, shared hosts the pass did
 * not admit the run for; the run stops fetching until it is started again.
 */
export type DurableIngestionStaging =
  | { status: "deduplicated"; activeRunId: string | null }
  | { status: "stopped" }
  | { status: "released" }
  | { status: "yielded"; claims: HostClaims }
  | { status: "staged" };

/**
 * Runs part of a run's lifecycle, recording a failure so repeated failures
 * count toward abandoning the run, then rethrows.
 */
export async function recordingFailure<T>(
  runId: string,
  markRunFailed: DurableIngestionOperations["markRunFailed"],
  work: () => Promise<T>,
): Promise<T> {
  try {
    return await work();
  } catch (error) {
    try {
      await markRunFailed(
        runId,
        `Durable ingestion failed: ${formatError(error)}`,
      );
    } catch (markError) {
      console.error("Failed to record durable ingestion failure", markError);
    }
    throw error;
  }
}

/**
 * Fetches, stages, and validates the run's sources. This touches only the
 * run's own rows and snapshot chunks, so runs for different sources stage in
 * parallel.
 */
export async function stageDurableIngestion(params: {
  runId: string;
  operations: DurableIngestionOperations;
}): Promise<DurableIngestionStaging> {
  // Invoke step callbacks without serializing the operations object as `this`.
  const { initialize, validateSources, markRunFailed } = params.operations;
  return recordingFailure(params.runId, markRunFailed, async () => {
    const initialized = await initialize(params.runId);
    if (initialized.status === "deduplicated") return initialized;
    const ingestSource = (initialCursor: DurableWorkflowCursor) =>
      ingestDurableSource({
        runId: params.runId,
        initialCursor,
        operations: params.operations,
      });
    const results = await Promise.all(
      initialized.initialCursors.map(ingestSource),
    );
    for (const result of results)
      if (result.status === "paused" && result.needsClaims)
        return { status: "yielded" as const, claims: result.needsClaims };
    const validation = await validateSources(params.runId);
    switch (validation.status) {
      case "stopped":
        return { status: "stopped" };
      case "released":
        return { status: "released" };
      case "ready":
        return { status: "staged" };
    }
  });
}

/**
 * Reconciles a staged run into the shared inventory. Callers serialize commits
 * across runs because sources can list the same VIN.
 */
export async function commitDurableIngestion(params: {
  runId: string;
  operations: DurableIngestionOperations;
}): Promise<{ status: "stopped" } | DurableIngestionCompletion> {
  const { reconcile, markRunFailed, waitForPublicationMode } =
    params.operations;
  return recordingFailure(params.runId, markRunFailed, async () => {
    while (true) {
      const reconciliation = await reconcile(params.runId);
      if (reconciliation.status === "stopped") return reconciliation;
      if (reconciliation.status === "mode_unavailable") {
        await waitForPublicationMode();
        continue;
      }
      if (reconciliation.status === "complete") {
        return {
          status: "completed",
          ingestion: reconciliation.result,
          search: reconciliation.search,
        };
      }
    }
  });
}

export async function executeDurableIngestion(params: {
  runId: string;
  operations: DurableIngestionOperations;
}): Promise<DurableIngestionExecution> {
  const staging = await stageDurableIngestion(params);
  if (staging.status !== "staged") return staging;
  return commitDurableIngestion(params);
}
