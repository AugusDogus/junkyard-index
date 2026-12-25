import type { WrenchApartChunkReceipt } from "./wrenchapart-observed";
import type { PullNSaveChunk } from "./pullnsave-receipt";
import type { ChesterfieldChunkReceipt } from "./chesterfield-chunk-receipt";
import type { UrgiisChunkReceipt } from "./urgiis-receipt";
import type { YardCheckReport } from "~/lib/yard-check";
import type { ConnectorChunkStatus } from "./connector-chunk";
import type { IngestionSource } from "~/lib/ingestion-source";
import type {
  DurableCursorFor,
  DurableIngestionSource,
  DurableSourceCursor,
} from "./durable-source";
import type { Yard } from "~/lib/yard";
import type { CanonicalVehicle } from "./types";
import type { ValidationRejectionKind } from "./ingestion-validation";
import type { DeferralWait } from "./provider-chunk-clock";
import type { PausedChunkWait } from "./paused-chunk-wait";

export type InitializeDurableIngestionResult =
  | {
      status: "started";
      runId: string;
      sources: readonly DurableIngestionSource[];
    }
  | { status: "deduplicated"; activeRunId: string | null };

/**
 * A started run hands the workflow each source's first cursor. Workflow code
 * only passes cursors between steps, so it never loads provider cursor codecs.
 */
export type DurableIngestionStart =
  | {
      status: "started";
      runId: string;
      initialCursors: readonly DurableSourceCursor[];
    }
  | { status: "deduplicated"; activeRunId: string | null };

export interface DurableIngestionWakeupRun {
  action: "start" | "resume";
  runId: string;
  /** The run's source, or "all" for a local run across every source. */
  source: string;
  /** The run is still fetching its sources (stage "sources"). */
  fetching: boolean;
  /** A workflow has attached to the run, so it may be running now. */
  attached: boolean;
  /** Codes of the URG IIS tenants the run's cursor has finished (its
   * `completed` list), which decide the lanes it fetches from next; empty for
   * every other source. */
  tenantsDone: readonly string[];
}

/** A run stopped while fetching, whose last chunk may still be sending
 * requests until `releasedAt` plus `STOPPED_CHUNK_MS`. */
export interface DurableIngestionStoppedRun {
  /** A source key, or "all" for a run across every source. */
  source: string;
  releasedAt: number;
}

/**
 * Active: runs to start or resume. Waiting: nothing to run now, but a source
 * can still run today, at `retryAt` at the earliest. Complete: every enabled source published or used its
 * attempts today.
 */
export type DurableIngestionWakeupResult =
  | {
      status: "active";
      runs: DurableIngestionWakeupRun[];
      stopped: DurableIngestionStoppedRun[];
      /** When the next source without an active run is due a retry, if any
       * is due later than now. */
      retryAt: number | null;
    }
  | { status: "waiting"; retryAt: number }
  | { status: "complete" };

export interface DurableSourceChunkResult<
  Source extends DurableIngestionSource = DurableIngestionSource,
> {
  cursor: DurableCursorFor<Source>;
  status: ConnectorChunkStatus;
  count: number;
  errors: string[];
  pagesProcessed: number;
  uniqueVehicles?: number;
  duplicateVehicles?: number;
  rejectedVehicles?: number;
  /** Set only on a paused chunk a provider refusal ended early: the source
   * waits this out before its next chunk. */
  pausedWait?: PausedChunkWait;
}

/**
 * A chunk deferred before it advanced (no shared host turn in time, no
 * provider capacity, a provider not ready or refusing). Nothing was fetched or
 * checkpointed, so it never counts as progress; the source workflow retries
 * `cursor` after a pause. `cooldown` is the pause and no-progress limit the
 * deferral's cause asks for, or null for the source workflow's defaults.
 */
export interface DurableSourceChunkDeferral<
  Source extends DurableIngestionSource = DurableIngestionSource,
> {
  status: "deferred";
  cursor: DurableCursorFor<Source>;
  message: string;
  cooldown: DeferralWait | null;
}

export interface FetchedDurableSourceChunk<
  Source extends DurableIngestionSource = DurableIngestionSource,
> {
  cursor: DurableCursorFor<Source>;
  status: ConnectorChunkStatus;
  pagesProcessed: number;
  vehiclesProcessed: number;
  uniqueVehicles: number;
  duplicateVehicles: number;
  rejectedVehicles: number;
  errors: string[];
  warnings?: string[];
  urgiisChunk?: Omit<UrgiisChunkReceipt, "reportIds">;
  urgiisReceipt?: { sha256: string; size: number };
  vehicles: CanonicalVehicle[];
  yards: Yard[];
  observedVins?: string[];
  /** See `ConnectorChunkResult.yardChecks`. */
  yardChecks?: YardCheckReport[];
  chesterfieldReceipt?: ChesterfieldChunkReceipt;
  wrenchApartReceipt?: WrenchApartChunkReceipt;
  pullNSaveReceipt?: PullNSaveChunk;
  checkpointState?: unknown;
  /** See `ConnectorChunkResult.restart`. */
  restart?: true;
  /** See `ConnectorChunkResult.failureKind`. */
  failureKind?: ValidationRejectionKind;
  /** See `DurableSourceChunkResult.pausedWait`. */
  pausedWait?: PausedChunkWait;
}

/**
 * What a reconciled run still owes search. `pending`: the run holds the
 * commit until it projects its changes (or rebuilds) and matches alerts.
 * `skipped`: the run already released at its final reconciliation batch
 * without publishing search: search publication is switched off (its changes
 * wait for a later rebuild) or decoupled (the search projector publishes its
 * changes from the outbox).
 */
export type DurableSearchPublication = "pending" | "skipped";

export type DurableReconciliationBatchResult =
  | { status: "stopped" }
  /**
   * `ingestion-publication-mode` could not be read, so the batch did not
   * run. Nothing was written; the run waits and retries without counting a
   * failure, since a flags outage says nothing about the run.
   */
  | { status: "mode_unavailable" }
  | {
      status: "paused";
      phase: "upsert" | "missing";
      cursor: string | null;
    }
  | {
      status: "complete";
      result: DurableIngestionResult;
      search: DurableSearchPublication;
    };

export interface DurableIngestionResult {
  runId: string;
  totalUpserted: number;
  totalDeleted: number;
  counts: Record<IngestionSource, number>;
  errors: string[];
  durationMs: number;
}
