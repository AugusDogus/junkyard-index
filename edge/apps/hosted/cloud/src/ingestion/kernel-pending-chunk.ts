import type { IngestionSource } from "@junkyard-index/inventory/source";
import type { KernelUsageEvent } from "./contracts.ts";

/** Longest a chunk can run before the Worker gives up on it. */
const LONGEST_CHUNK_MS = 4 * 60_000;

/**
 * URG reads its yards behind a Cloudflare check through a billed browser, and a
 * chunk reports its spend, and which yards it stopped, only in its reply. So a
 * row for the whole chunk is saved before it starts and emptied when the reply
 * arrives. If the reply is lost, or this Worker dies, the row stays: the daily
 * cap counts it, and three in a day stop those yards (`KernelPendingChunk` in
 * `src/server/ingestion/kernel-usage-store.ts`).
 *
 * One row a pass: a pass ends at its first lost reply.
 */
export const KernelPendingChunk = {
  tracks: (source: IngestionSource) => source === "urgiis",

  begin: (source: IngestionSource, runId: string, startedAt: number): KernelUsageEvent => ({
    id: `kernel-yards:chunk:${runId}`,
    source,
    mode: "headful",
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
