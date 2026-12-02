import { createHash } from "node:crypto";
import type { ingestionSourceRun } from "~/schema";
import type { FetchedDurableSourceChunk } from "./durable-ingestion-types";
import type { IngestionSnapshotChunk } from "./ingestion-snapshot-store";

export interface PypNativeCheckpoint {
  runId: string;
  sourceRunId: string;
  sourceStartedAt: number;
  priorHead: string | null;
  priorPages: number;
  pages: number;
  status: "paused" | "complete";
  restart: boolean;
  snapshot: { pathname: string; sha256: string } | null;
}

export type SealPypChunk = (
  input: PypNativeCheckpoint,
) => Promise<string | null>;

const digest = /^[0-9a-f]{64}$/;

export async function nextPypNativeHead(
  seal: SealPypChunk | undefined,
  current: Pick<
    typeof ingestionSourceRun.$inferSelect,
    "id" | "runId" | "startedAt" | "pagesProcessed" | "pypNativeReceiptHead"
  >,
  fetched: Pick<
    FetchedDurableSourceChunk,
    "pagesProcessed" | "status" | "restart"
  >,
  snapshot: { pathname: string; chunk: IngestionSnapshotChunk } | null,
): Promise<string | null> {
  const priorHead = current.pypNativeReceiptHead;
  if (!seal || fetched.status === "failed" || fetched.pagesProcessed <= 0)
    return null;
  if (current.pagesProcessed > 0) {
    if (fetched.restart || priorHead === null || !digest.test(priorHead))
      return null;
  } else if (priorHead !== null) return null;
  try {
    const head = await seal({
      runId: current.runId,
      sourceRunId: current.id,
      sourceStartedAt: current.startedAt.getTime(),
      priorHead,
      priorPages: current.pagesProcessed,
      pages: fetched.pagesProcessed,
      status: fetched.status,
      restart: fetched.restart === true,
      snapshot: snapshot && {
        pathname: snapshot.pathname,
        // IngestionSnapshotStore gzips precisely this ordered JSON string.
        sha256: createHash("sha256")
          .update(JSON.stringify(snapshot.chunk))
          .digest("hex"),
      },
    });
    return head !== null && digest.test(head) && head !== priorHead
      ? head
      : null;
  } catch {
    // A missing native receipt breaks only the evidence chain. The ordinary
    // cursor and snapshot still commit and subsequent pages cannot revive it.
    return null;
  }
}
