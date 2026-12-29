import { expect, test } from "bun:test";
import { IngestionSnapshotStore } from "./ingestion-snapshot-store";

test("checkpoint state is stored apart from chunks and recognized by its path", async () => {
  const store = IngestionSnapshotStore.memory();
  const chunk = await store.put({
    runId: "run",
    source: "hollanderstores",
    chunk: { vehicles: [], observedVins: ["VIN1"] },
  });
  const state = await store.putCheckpointState({
    runId: "run",
    source: "hollanderstores",
    state: { census: ["VIN1"] },
  });

  expect(IngestionSnapshotStore.isCheckpointStatePath(chunk)).toBe(false);
  expect(IngestionSnapshotStore.isCheckpointStatePath(state)).toBe(true);
  // Old chunks that embedded their checkpoint state are ordinary chunks.
  expect(
    IngestionSnapshotStore.isCheckpointStatePath(
      "ingestion-runs/run/hollanderstores/chunk-AbC123.json.gz",
    ),
  ).toBe(false);
  expect(await store.load(state)).toEqual({
    vehicles: [],
    observedVins: [],
    checkpointState: { census: ["VIN1"] },
  });
});
