import { CONTAINER_CHUNK_TIMEOUT_MS } from "@junkyard-index/inventory/chunk-limits";
import type { IngestionSource } from "@junkyard-index/inventory/source";
import type { KernelUsageEvent } from "./contracts.ts";

/** Longest a chunk can run before the Worker gives up on it. */
const LONGEST_CHUNK_MS = CONTAINER_CHUNK_TIMEOUT_MS;

/** Each tracked source's row id, and the mode its browsers bill at. Only URG's
 * ids may start with `kernel-yards:chunk:`: the crawler stops its yards once
 * three such rows a day are lost (`KernelPendingChunk.isLost` in
 * `src/server/ingestion/kernel-usage-store.ts`). */
const TRACKED = {
  urgiis: { idPrefix: "kernel-yards:chunk:", mode: "headful" },
  upullrparts: { idPrefix: "kernel-chunk:upullrparts:", mode: "headful" },
} as const satisfies Partial<
  Record<IngestionSource, { idPrefix: string; mode: KernelUsageEvent["mode"] }>
>;

type TrackedSource = keyof typeof TRACKED;

/**
 * A chunk reports the billed browsers it opened only in its reply. So a row for
 * the whole chunk is saved before it starts and emptied when the reply arrives.
 * If the reply is lost, or this Worker dies, the row stays and the source's
 * daily and monthly caps count it.
 *
 * One row a pass: a pass ends at its first lost reply.
 */
export const KernelPendingChunk = {
  tracks: (source: IngestionSource): source is TrackedSource => source in TRACKED,

  /** Whether the source's chunks still run when the ledger cannot be used. Most
   * URG yards need no browser; every U Pull R Parts search needs one. */
  runsWithoutKernel: (source: IngestionSource) => source === "urgiis",

  /** Whether a failed chunk that reports its browsers settles its row. URG's row
   * stays, in place of those browsers: a failed reply still loses which yards
   * stopped, which is what its three-a-day limit counts. */
  settlesOnFailure: (source: IngestionSource) => source !== "urgiis",

  begin: (source: TrackedSource, runId: string, startedAt: number): KernelUsageEvent => ({
    id: `${TRACKED[source].idPrefix}${runId}`,
    source,
    mode: TRACKED[source].mode,
    startedAt,
    endedAt: startedAt + LONGEST_CHUNK_MS,
  }),

  /** The chunk's own rows arrived, or it never reached a container. */
  settled: (row: KernelUsageEvent): KernelUsageEvent => ({ ...row, endedAt: row.startedAt }),

  /** Its reply was lost after this long. Never empty, so it counts as lost. */
  lost: (row: KernelUsageEvent, now: number): KernelUsageEvent => ({
    ...row,
    endedAt: Math.max(row.startedAt + 1, now),
  }),
} as const;
