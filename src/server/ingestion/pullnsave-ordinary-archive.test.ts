import { expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { drizzle } from "drizzle-orm/libsql";
import { createDurableIngestionRepository } from "./durable-ingestion-repository";
import {
  createTestClient,
  makeVehicle,
  TEST_SCHEMA,
} from "./durable-ingestion-test-fixtures";
import type { FetchedDurableSourceChunk } from "./durable-ingestion-types";
import { IngestionSnapshotStore } from "./ingestion-snapshot-store";
import { loadPublishedPullNSaveArchive } from "./pullnsave-ordinary-archive";
import { PULLNSAVE_SEARCH_URL } from "./pullnsave-receipt";
import { PULLNSAVE_INVENTORY_PAGE_URL } from "./pullnsave-config";

test("archives only winning Pull-N-Save snapshots after the actual ordinary publication", async () => {
  const { client, cleanup } = createTestClient();
  try {
    await client.executeMultiple(TEST_SCHEMA);
    const database = drizzle(client);
    const store = IngestionSnapshotStore.memory();
    const repository = createDurableIngestionRepository(
      database,
      client,
      store,
    );
    const runId = randomUUID();
    const now = Date.now();
    await repository.initialize(runId, async () => ["pullnsave"]);
    const wire = {
      status: 200 as const,
      sentAt: now + 10,
      receivedAt: now + 20,
      finishedAt: now + 30,
      sha256: "a".repeat(64),
      bytes: 2,
      body: "W10=",
    };
    const vehicle = {
      ...makeVehicle("VIN-OF-WINNING-CHUNK"),
      source: "pullnsave" as const,
      locationCode: "PNS-SLC",
    };
    const fetched: FetchedDurableSourceChunk<"pullnsave"> = {
      cursor: { source: "pullnsave", page: 2 },
      status: "complete",
      pagesProcessed: 1,
      vehiclesProcessed: 1,
      uniqueVehicles: 1,
      duplicateVehicles: 0,
      rejectedVehicles: 0,
      errors: [],
      vehicles: [vehicle],
      yards: [],
      pullNSaveReceipt: {
        page: 1,
        status: "complete",
        responses: [
          {
            ...wire,
            method: "GET",
            url: PULLNSAVE_INVENTORY_PAGE_URL,
            requestBody: null,
          },
          {
            ...wire,
            method: "POST",
            url: PULLNSAVE_SEARCH_URL,
            requestBody: '{"pageNumber":1,"pageSize":100}',
          },
        ],
      },
    };
    const checkpoint = {
      runId,
      requestedCursor: { source: "pullnsave" as const, page: 1 },
      fetched,
    };
    await repository.checkpointChunk(checkpoint);
    await repository.checkpointChunk({
      ...checkpoint,
      fetched: { ...fetched, vehicles: [] },
    });
    await client.execute({
      sql: "UPDATE ingestion_source_run SET acceptance_status='accepted', unique_vehicles=1 WHERE run_id=?",
      args: [runId],
    });
    expect(
      await loadPublishedPullNSaveArchive(database, store, runId),
    ).toBeNull();
    await client.execute({
      sql: "UPDATE ingestion_run SET commit_started_at=?, inventory_published_at=? WHERE id=?",
      args: [now + 200, now + 400, runId],
    });
    const archive = await loadPublishedPullNSaveArchive(database, store, runId);
    expect(archive).not.toBeNull();
    const expectedSha = createHash("sha256")
      .update(JSON.stringify([[vehicle.vin, vehicle.locationCode]]))
      .digest("hex");
    expect(JSON.parse(archive?.body.toString() ?? "null")).toMatchObject({
      runId,
      ordinaryClock: { commitStartedAt: now + 200, publishedAt: now + 400 },
      accepted: {
        pages: 1,
        vehicles: 1,
        processed: 1,
        rejected: 0,
        rosterSha256: expectedSha,
      },
      chunks: [fetched.pullNSaveReceipt],
    });
  } finally {
    cleanup();
  }
});
