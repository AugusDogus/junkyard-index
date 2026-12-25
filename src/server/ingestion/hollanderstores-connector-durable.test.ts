import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { streamHollanderstoresInventory } from "./hollanderstores-connector";
import { hollanderstoresSeedDecode as decode } from "./hollanderstores-connector-test-support";
import { streamHollanderstoresDurableInventory } from "./hollanderstores-durable";
import { IngestionSnapshotStore } from "./ingestion-snapshot-store";
import {
  HOLLANDERSTORES_YARDS,
  type HollanderstoresYard,
} from "./hollanderstores-yard-metadata";
import type { HollanderstoresVehicle } from "./hollanderstores-snapshot";
import {
  parseDurableSourceCursor,
  serializeDurableSourceCursor,
  getDurableSourceDefinition,
} from "./durable-source";
import {
  hollanderstoresExpected as expected,
  hollanderstoresFixture as fixture,
} from "./hollanderstores-test-fixtures";

describe("Hollander Stores saved complete census", () => {
  test("durable chunks round trip, emit only after closing and perform no work on terminal resume", async () => {
    const batches: HollanderstoresVehicle[][] = [],
      calls: string[] = [],
      decoded: string[] = [];
    const onBatch = (vehicles: HollanderstoresVehicle[]) =>
      Effect.sync(() => {
        batches.push(vehicles);
      });
    const readPage = (yard: HollanderstoresYard) =>
      Effect.sync(() => {
        calls.push(yard.code);
        return fixture(
          yard.code +
            (calls.length > HOLLANDERSTORES_YARDS.length ? "-closing" : ""),
        );
      });
    const decodeBatch = (vins: readonly string[]) => {
      decoded.push(...vins);
      expect(vins.length).toBeLessThanOrEqual(50);
      return decode(vins);
    };
    const store = IngestionSnapshotStore.memory();
    const loadState = async (path: string) =>
      (await store.load(path)).checkpointState;
    let cursor = getDurableSourceDefinition("hollanderstores").initialCursor;
    for (let step = 0; step < 1000; step++) {
      const result = await Effect.runPromise(
        streamHollanderstoresDurableInventory(
          {
            startCursor: cursor,
            loadState,
            maxPages: 8,
            readPage,
            onBatch,
          },
          (options) =>
            streamHollanderstoresInventory({ ...options, decodeBatch }),
        ),
      );
      const statePath = await store.put({
        runId: "offline",
        source: "hollanderstores",
        chunk: {
          vehicles: [],
          observedVins: [],
          checkpointState: result.checkpointState,
        },
      });
      const persisted = { ...result.cursor, statePath };
      const serialized = serializeDurableSourceCursor(persisted);
      expect(Buffer.byteLength(serialized)).toBeLessThan(2048);
      expect(
        Buffer.byteLength(
          JSON.stringify({
            cursor: persisted,
            status: result.status,
            count: result.count,
            pagesProcessed: result.pagesProcessed,
            errors: result.errors,
          }),
        ),
      ).toBeLessThan(2048);
      const resumed = parseDurableSourceCursor("hollanderstores", serialized);
      if (resumed.source !== "hollanderstores")
        throw new Error("Wrong durable source");
      cursor = resumed;
      if (result.status === "complete") {
        expect(result.count).toBe(expected.count);
        break;
      }
      expect(batches).toHaveLength(0);
      expect(result.accounting.recordsProcessed).toBe(0);
    }
    expect(cursor.phase).toBe("complete");
    expect(calls).toEqual(
      [...HOLLANDERSTORES_YARDS, ...HOLLANDERSTORES_YARDS].map((y) => y.code),
    );
    expect(new Set(decoded).size).toBe(decoded.length);
    expect(decoded.length).toBeGreaterThan(200);
    expect(batches).toHaveLength(1);
    const terminal = await Effect.runPromise(
      streamHollanderstoresDurableInventory(
        {
          startCursor: cursor,
          loadState,
          readPage,
          onBatch,
        },
        (options) =>
          streamHollanderstoresInventory({ ...options, decodeBatch }),
      ),
    );
    expect(terminal.count).toBe(0);
    expect(calls).toHaveLength(2 * HOLLANDERSTORES_YARDS.length);
    expect(batches).toHaveLength(1);
  }, 600_000);
});
