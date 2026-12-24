import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/libsql";
import { createDurableIngestionRepository } from "./durable-ingestion-repository";
import {
  createTestClient,
  stagedSnapshots,
  TEST_SCHEMA,
} from "./durable-ingestion-test-fixtures";
import type { FetchedDurableSourceChunk } from "./durable-ingestion-types";
import { IngestionSnapshotStore } from "./ingestion-snapshot-store";
import { UrgiisCursor } from "./urgiis-cursor";
import { UrgiisRunCursor } from "./urgiis-run-cursor";
import { URGIIS_TENANTS } from "./urgiis-configuration";
import { urgiisWinningRefs } from "./urgiis-receipt";
import { parseSnapshotChunks } from "./ingestion-snapshot-cleanup";

test("terminal URG census selects only the receipt pointers committed by the cursor race", async () => {
  const db = createTestClient(),
    store = IngestionSnapshotStore.memory(),
    runId = crypto.randomUUID();
  const repo = createDurableIngestionRepository(
    drizzle(db.client),
    db.client,
    store,
  );
  const ref = (id: string) => ({ sha256: id.repeat(64), size: 71 });
  try {
    await db.client.executeMultiple(TEST_SCHEMA);
    await repo.initialize(runId, async () => ["urgiis"]);
    const initial = UrgiisCursor.initial();
    const working = UrgiisRunCursor.parse(
      UrgiisCursor.checkpoint({
        ...initial,
        startedAt: 100,
        asOf: 100,
        runKind: "cold",
      }),
    );
    const chunk: FetchedDurableSourceChunk<"urgiis"> = {
      cursor: working,
      status: "paused",
      pagesProcessed: 0,
      vehiclesProcessed: 0,
      uniqueVehicles: 0,
      duplicateVehicles: 0,
      rejectedVehicles: 0,
      errors: [],
      vehicles: [],
      yards: [],
    };
    const race = await Promise.all(
      ["a", "b"].map((k) =>
        repo.checkpointChunk({
          runId,
          requestedCursor: UrgiisRunCursor.parse(initial),
          fetched: { ...chunk, urgiisReceipt: ref(k) },
        }),
      ),
    );
    expect(race[0]?.cursor).toEqual(race[1]?.cursor);
    const [source] = await repo.getSourceRuns(runId);
    if (!source) throw new Error("Missing URG source run");
    const winners = urgiisWinningRefs(
      parseSnapshotChunks(source.snapshotChunks),
    );
    expect(winners).toHaveLength(1);
    expect(store.pathnames()).toEqual([]);
    const terminal = UrgiisRunCursor.parse(
      UrgiisCursor.checkpoint({
        source: "urgiis",
        scope: initial.scope,
        version: 2,
        startedAt: 100,
        runKind: "cold",
        asOf: 100,
        statePath: null,
        stateHash: "ab",
        requests: 0,
        bytes: 0,
        completed: URGIIS_TENANTS.map((t) => ({
          code: t.code,
          blocked: "fixture",
        })),
        phase: "complete",
      }),
    );
    const saved = await repo.checkpointChunk({
      runId,
      requestedCursor: working,
      fetched: {
        ...chunk,
        cursor: terminal,
        status: "complete",
        checkpointState: { version: 1, tenants: [] },
        urgiisReceipt: ref("c"),
      },
    });
    if (!saved.cursor.statePath)
      throw new Error("Missing terminal URG checkpoint");
    expect((await store.load(saved.cursor.statePath)).urgiisManifest).toEqual([
      ...winners,
      ref("c"),
    ]);
    expect(
      (await stagedSnapshots(db.client, store, runId)).vehicles,
    ).toHaveLength(0);
    expect(store.pathnames()).toEqual([saved.cursor.statePath]);
  } finally {
    db.cleanup();
  }
});
