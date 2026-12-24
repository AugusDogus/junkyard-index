import { parseAcceptedSources } from "./durable-run-state";
import { type IngestionSnapshotStore } from "./ingestion-snapshot-store";
import { urgiisWireUrl } from "./urgiis-model-route";
import { UrgiisCursor } from "./urgiis-cursor";
import { UrgiisRunCursor } from "./urgiis-run-cursor";
import { UrgiisCensus } from "./urgiis-census";
import { URGIIS_TENANTS } from "./urgiis-configuration";
import { urgiisFingerprint } from "./urgiis-traversal";
import { digestIis, postUrgiisReceipt } from "./urgiis-ordinary";
import type { CrawlBudget } from "./crawl-permit";

type PublishedRun = {
  id: string;
  source: string;
  scheduleKey: string | null;
  acceptedSources: string | null;
  inventoryPublishedAt: Date | null;
};
type SourceRun = {
  id: string;
  runId: string;
  source: string;
  status: string;
  acceptanceStatus: string;
  nextCursor: string | null;
  completedAt: Date | null;
};

// Only the source row selected by the ordinary publisher can name this object.
// Its terminal state's immutable Blob was installed by the winning cursor CAS.
export async function publishedUrgiisManifest(
  run: PublishedRun,
  source: SourceRun,
  store: Pick<IngestionSnapshotStore, "load">,
) {
  if (
    source.runId !== run.id ||
    source.id !== run.id + ":urgiis" ||
    run.source !== "urgiis" ||
    source.source !== "urgiis" ||
    !run.scheduleKey ||
    !run.inventoryPublishedAt ||
    !parseAcceptedSources(run.acceptedSources).includes("urgiis") ||
    source.status !== "success" ||
    source.acceptanceStatus !== "accepted" ||
    !source.nextCursor ||
    !source.completedAt
  )
    return;
  const cursor = UrgiisCursor.fromWire(source.nextCursor);
  if (
    cursor.phase !== "complete" ||
    !cursor.statePath ||
    !cursor.stateHash ||
    !cursor.startedAt ||
    !cursor.statePath.startsWith(
      "ingestion-runs/" + run.id + "/urgiis/checkpoint-state/",
    )
  )
    throw new Error(
      "Published URG cursor has no terminal census for this run.",
    );
  const snapshot = await store.load(cursor.statePath);
  if (!snapshot.urgiisManifest?.length)
    throw new Error("Published URG state has no winning receipt manifest.");
  const state = UrgiisCensus.parse(
    snapshot.checkpointState,
    URGIIS_TENANTS,
    run.inventoryPublishedAt.getTime(),
  );
  if (urgiisFingerprint(state) !== cursor.stateHash)
    throw new Error("Published URG census differs from its terminal cursor.");
  // A closed incremental day proves the record arrays for its fresh pages.
  // Carried models remain bound to the accepted census and have no new send.
  const freshPages: Record<string, string> = {};
  for (const site of URGIIS_TENANTS) {
    const accepted = state.tenants.find((t) => t.code === site.code);
    if (!accepted || accepted.acceptedAt < cursor.startedAt) continue;
    const pages = accepted.entries.flatMap((entry) =>
      entry.kind === "arrivals" ||
      (entry.kind === "model" && entry.freshness.kind === "read")
        ? [
            JSON.stringify([
              urgiisWireUrl(new URL(entry.url).pathname, site),
              digestIis(JSON.stringify(entry.records)),
            ]),
          ]
        : [],
    );
    freshPages[site.yard.code] = digestIis(JSON.stringify(pages.sort()));
  }
  return JSON.stringify({
    version: 1,
    runId: run.id,
    schedule: run.scheduleKey,
    startedAt: cursor.startedAt,
    completedAt: source.completedAt.getTime(),
    publishedAt: run.inventoryPublishedAt.getTime(),
    initial: UrgiisRunCursor.initial().checksum,
    terminal: cursor.checksum,
    stateHash: cursor.stateHash,
    censusSha256: digestIis(JSON.stringify(state)),
    freshPages,
    completed: cursor.completed,
    refs: snapshot.urgiisManifest,
  });
}

export async function retainUrgiisCompletion(
  run: PublishedRun,
  source: SourceRun,
  store: Pick<IngestionSnapshotStore, "load">,
  budget: CrawlBudget,
) {
  const body = await publishedUrgiisManifest(run, source, store);
  if (!body)
    throw new Error("Missing accepted URG publication for run " + run.id + ".");
  const hash = digestIis(body);
  const result = await postUrgiisReceipt(
    budget,
    "published",
    body,
    { "content-type": "application/json", "x-urgiis-sha256": hash },
    AbortSignal.timeout(15000),
  );
  await result.body?.cancel();
  if (result.status !== 204 || result.headers.get("etag") !== '"' + hash + '"')
    throw new Error(
      "Could not verify the published URG manifest for " +
        run.id +
        ". Retry the status step before the next published census replaces its state.",
    );
}
