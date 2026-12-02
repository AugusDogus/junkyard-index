import { createHash } from "node:crypto";
import { get, put } from "@vercel/blob";
import { and, eq, isNotNull } from "drizzle-orm";
import type { LibSQLDatabase } from "drizzle-orm/libsql";
import { ingestionRun, ingestionSourceRun } from "~/schema";
import { isDurableSourceCursorTerminal } from "./durable-source";
import type { IngestionSnapshotStore } from "./ingestion-snapshot-store";
import {
  PULLNSAVE_ARCHIVE_LIMIT,
  type PullNSaveChunk,
} from "./pullnsave-receipt";
import { loadSourceSnapshot } from "./run-snapshot-inventory";

const digest = (input: Uint8Array | string) =>
  createHash("sha256").update(input).digest("hex");

export function pullNSaveCaptureEnabled() {
  return (
    process.env.VERCEL === "1" &&
    process.env.VERCEL_ENV === "production" &&
    process.env.PULLNSAVE_PASSIVE_CAPTURE === "true"
  );
}

export async function loadPublishedPullNSaveArchive(
  database: LibSQLDatabase,
  store: IngestionSnapshotStore,
  runId: string,
) {
  const [run] = await database
    .select({
      sourceRun: ingestionSourceRun,
      start: ingestionRun.startedAt,
      published: ingestionRun.inventoryPublishedAt,
      commit: ingestionRun.commitStartedAt,
    })
    .from(ingestionSourceRun)
    .innerJoin(ingestionRun, eq(ingestionSourceRun.runId, ingestionRun.id))
    .where(
      and(
        eq(ingestionRun.id, runId),
        eq(ingestionSourceRun.source, "pullnsave"),
        eq(ingestionSourceRun.status, "success"),
        eq(ingestionSourceRun.acceptanceStatus, "accepted"),
        isNotNull(ingestionRun.inventoryPublishedAt),
      ),
    )
    .limit(1);
  if (!run?.published) return null;
  const { sourceRun, start, published, commit } = run;
  if (!commit || commit < start || published < commit)
    throw new Error(
      "Pull-N-Save publication lacks its real ordinary commit claim.",
    );
  if (!isDurableSourceCursorTerminal("pullnsave", sourceRun.nextCursor))
    throw new Error("Published source run has no terminal Pull-N-Save cursor.");
  const chunks: PullNSaveChunk[] = [];
  const snapshot = await loadSourceSnapshot(
    store,
    sourceRun.snapshotChunks,
    (chunk) => {
      if (!chunk.pullNSaveReceipt || chunk.restart)
        throw new Error(
          "Pull-N-Save winning snapshot has no complete native receipt.",
        );
      chunks.push(chunk.pullNSaveReceipt);
    },
  );
  let page = 1;
  for (const [i, chunk] of chunks.entries()) {
    const pages = chunk.responses.length - 1;
    const final = i === chunks.length - 1;
    if (
      chunk.page !== page ||
      chunk.status !== (final ? "complete" : "paused") ||
      (!final && pages !== 10)
    )
      throw new Error(
        "Pull-N-Save native chunks do not follow the winning cursor.",
      );
    page += pages;
  }
  if (
    page !== sourceRun.pagesProcessed + 1 ||
    snapshot.observedVins.size > 0 ||
    snapshot.vehicles.size !== sourceRun.uniqueVehicles
  )
    throw new Error(
      "Pull-N-Save native receipts do not cover its accepted roster or cursor.",
    );
  const roster = [...snapshot.vehicles.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([vin, row]) => [vin, row.locationCode]);
  const day = start.toISOString().slice(0, 10);
  const body = Buffer.from(
    JSON.stringify({
      version: 1,
      source: "pullnsave",
      runId,
      startedAt: start.getTime(),
      ordinaryClock: {
        commitStartedAt: commit.getTime(),
        publishedAt: published.getTime(),
      },
      accepted: {
        pages: sourceRun.pagesProcessed,
        vehicles: sourceRun.uniqueVehicles,
        processed: sourceRun.vehiclesProcessed,
        rejected: sourceRun.rejectedVehicles,
        rosterSha256: digest(JSON.stringify(roster)),
      },
      chunks,
    }),
  );
  if (body.length > PULLNSAVE_ARCHIVE_LIMIT)
    throw new Error("Pull-N-Save ordinary archive exceeds its transfer limit.");
  const sha256 = digest(body);
  return {
    day,
    sha256,
    body,
    path: `pullnsave-ordinary/${day}/${runId}/${sha256}.json`,
  };
}

export async function retainPublishedPullNSave(
  database: LibSQLDatabase,
  store: IngestionSnapshotStore,
  runId: string,
  token: string,
) {
  // Private storage must not spend the legacy reconciliation step's remaining time.
  const controller = new AbortController();
  const { signal } = controller;
  let timer: ReturnType<typeof setTimeout> | undefined;
  async function retain() {
    const archive = await loadPublishedPullNSaveArchive(database, store, runId);
    if (!archive) return;
    signal.throwIfAborted();
    try {
      await put(archive.path, archive.body, {
        token,
        access: "private",
        addRandomSuffix: false,
        allowOverwrite: false,
        contentType: "application/json",
        abortSignal: signal,
      });
    } catch {
      // An identical step retry can find the immutable object already present.
      signal.throwIfAborted();
    }
    const stored = await get(archive.path, {
      token,
      access: "private",
      useCache: false,
      abortSignal: signal,
      headers: { "accept-encoding": "identity" },
    });
    if (
      stored?.statusCode !== 200 ||
      stored.blob.pathname !== archive.path ||
      stored.blob.size !== archive.body.length
    ) {
      await stored?.stream?.cancel();
      throw new Error(
        "Pull-N-Save archive has missing or changed readback metadata.",
      );
    }
    const raw = new Uint8Array(await new Response(stored.stream).arrayBuffer());
    if (raw.length !== archive.body.length || digest(raw) !== archive.sha256)
      throw new Error(
        "Pull-N-Save archive readback differs from the winning payload.",
      );
    console.info("[Ingestion] Retained published Pull-N-Save archive", {
      runId,
      day: archive.day,
      pathname: archive.path,
      sha256: archive.sha256,
      bytes: archive.body.length,
    });
  }
  try {
    await Promise.race([
      retain(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(
            new Error("Timed out retaining published Pull-N-Save evidence."),
          );
        }, 8000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
