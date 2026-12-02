import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { drizzle } from "drizzle-orm/libsql";
import { ChesterfieldCursor } from "./chesterfield-cursor";
import type { ChesterfieldAcceptedSnapshot } from "./chesterfield-chunk-receipt";
import { createDurableIngestionRepository } from "./durable-ingestion-repository";
import {
  createTestClient,
  makeVehicle,
  TEST_SCHEMA,
} from "./durable-ingestion-test-fixtures";
import type { FetchedDurableSourceChunk } from "./durable-ingestion-types";
import { validateDurableSourceRuns } from "./durable-source-validation";
import { IngestionSnapshotStore } from "./ingestion-snapshot-store";

test("only the guarded winning snapshot supplies the accepted Chesterfield head", async () => {
  const { client, cleanup } = createTestClient();
  try {
    await client.executeMultiple(TEST_SCHEMA);
    const database = drizzle(client);
    const snapshotStore = IngestionSnapshotStore.memory();
    const repository = createDurableIngestionRepository(
      database,
      client,
      snapshotStore,
    );
    const runId = randomUUID();
    await repository.initialize(runId, async () => ["chesterfield"]);
    const winner = {
      day: "2026-12-02",
      chunkId: randomUUID(),
      sha256: "a".repeat(64),
    };
    const vehicles = Array.from({ length: 703 }, (_, i) => ({
      ...makeVehicle(String(i).padStart(17, "0")),
      source: "chesterfield" as const,
      locationCode: ["Richmond", "Fort Lee", "Southside"][i % 3] ?? "Richmond",
    }));
    const fetched: FetchedDurableSourceChunk<"chesterfield"> = {
      cursor: { source: "chesterfield", phase: "complete" },
      status: "complete",
      pagesProcessed: 7,
      vehiclesProcessed: 704,
      uniqueVehicles: 703,
      duplicateVehicles: 0,
      rejectedVehicles: 1,
      errors: [],
      vehicles,
      yards: [],
      observedVins: ["REJECTED-VIN"],
      chesterfieldReceipt: winner,
    };
    const checkpoint = {
      runId,
      requestedCursor: ChesterfieldCursor.initial,
      fetched,
    };
    await repository.checkpointChunk(checkpoint);
    await repository.checkpointChunk({
      ...checkpoint,
      fetched: {
        ...fetched,
        chesterfieldReceipt: { ...winner, chunkId: randomUUID() },
        observedVins: ["LOSER"],
      },
    });
    const accepted: ChesterfieldAcceptedSnapshot[] = [];
    const now = new Date();
    const result = await validateDurableSourceRuns({
      runId,
      database,
      batchClient: client,
      snapshotStore,
      now,
      retainChesterfield: async (head) => {
        accepted.push(head);
      },
    });
    expect(result.status).toBe("ready");
    expect(accepted).toEqual([
      {
        version: 1,
        pagesProcessed: 7,
        winners: [winner],
        ordinary: {
          source: "chesterfield",
          status: "accepted",
          legacyRunId: runId,
          acceptedAt: now.getTime(),
          vehicles,
          observedVins: ["REJECTED-VIN"],
          recordsProcessed: 704,
          recordsRejected: 1,
          duplicateVehicles: 0,
        },
      },
    ]);
  } finally {
    cleanup();
  }
});
