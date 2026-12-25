import { afterEach, expect, test } from "bun:test";
import { Effect } from "effect";
import { soakSix03Inventory } from "../../../scripts/soak-six03";
import {
  isDurableSourceCursorTerminal,
  parseDurableSourceCursor,
  serializeDurableSourceCursor,
} from "./durable-source";
import { streamSix03InventoryWithRequestGate } from "./six03-connector";
import {
  closingState,
  fixtures,
  gate,
  original,
  serve,
} from "./six03-connector-test-support";
import { Six03Cursor, SIX03_MAX_CURSOR_BYTES } from "./six03-cursor";
import { parseSix03Catalog } from "./six03-parser";
import { six03PendingPosts } from "./six03-snapshot";
import { six03IndependentOracle } from "./six03-test-fixtures";
import type { Six03CanonicalVehicle } from "./six03-transform";
import {
  SIX03_CATALOG,
  SIX03_CONTACT,
  SIX03_ORIGIN,
} from "./six03-yard-metadata";

afterEach(() => {
  globalThis.fetch = original;
});

test("603 replays every saved native control through serialized 8-page checkpoints and compares the independent full-field oracle", async () => {
  const requests = serve();
  const emitted: Six03CanonicalVehicle[] = [];
  let yards = 0;
  let chunks = 0;
  let largestCursor = 0;
  const summary = await soakSix03Inventory(async (cursor, maxPages) => {
    // The soak passes each result's cursor to the next chunk, so its wire is
    // measured here once; only the terminal cursor is measured on return.
    const wire = Six03Cursor.serialize(cursor);
    largestCursor = Math.max(largestCursor, Buffer.byteLength(wire));
    const result = await Effect.runPromise(
      streamSix03InventoryWithRequestGate(
        {
          startCursor: Six03Cursor.parse(wire),
          maxPages,
          onBatch: (vehicles) =>
            Effect.sync(() => {
              expect(requests.length).toBe(1029);
              emitted.push(...vehicles);
            }),
          onYards: (values) =>
            Effect.sync(() => {
              yards += values.length;
            }),
        },
        gate,
      ),
    );
    chunks++;
    expect(result.pagesProcessed).toBeLessThanOrEqual(8);
    if (result.status === "complete")
      largestCursor = Math.max(
        largestCursor,
        Buffer.byteLength(Six03Cursor.serialize(result.cursor)),
      );
    if (result.status === "paused") {
      expect(emitted).toHaveLength(0);
      expect(yards).toBe(0);
      expect(result.count).toBe(0);
      expect(result.observedVins).toEqual([]);
      expect(result.accounting.recordsProcessed).toBe(0);
    }
    return result;
  });
  expect(summary.status).toBe("complete");
  expect(chunks).toBe(129);
  expect(requests).toHaveLength(1029);
  expect(summary.pagesProcessed).toBe(1029);
  expect(summary.count).toBe(973);
  expect(summary.accounting).toEqual({
    recordsProcessed: 1033,
    recordsExcluded: 0,
    recordsRejected: 60,
    duplicateVehicles: 0,
  });
  expect(summary.observedVins).toHaveLength(26);
  expect(yards).toBe(1);
  expect(largestCursor).toBeLessThan(SIX03_MAX_CURSOR_BYTES);
  const oracle = six03IndependentOracle();
  const sortByVin = (
    a: { vin?: string | number | null },
    b: { vin?: string | number | null },
  ) => String(a.vin).localeCompare(String(b.vin));
  expect([...emitted].sort(sortByVin)).toEqual([...oracle].sort(sortByVin));
  expect(emitted.every((vehicle) => Object.keys(vehicle).length === 25)).toBe(
    true,
  );
  const pending = six03PendingPosts(parseSix03Catalog(fixtures.catalog));
  expect(requests.slice(-4)).toEqual([
    SIX03_CONTACT,
    SIX03_CATALOG,
    SIX03_ORIGIN + pending[0]?.[0],
    SIX03_ORIGIN + pending.at(-1)?.[0],
  ]);
  // Without a previous census the run is cold and publishes a census of
  // every fetched donor for the next run to carry.
  expect(summary.warnings).toContain(
    "603 donor census: Read 1023 of 1023 model pages (cold 1023); carried 0.",
  );
  if (summary.cursor.phase !== "complete" || !summary.cursor.census)
    throw new Error("Expected a terminal 603 census");
  expect(summary.cursor.census.models).toHaveLength(1023);
  const wire = serializeDurableSourceCursor(summary.cursor);
  expect(
    serializeDurableSourceCursor(parseDurableSourceCursor("six03", wire)),
  ).toBe(wire);
  expect(isDurableSourceCursorTerminal("six03", wire)).toBe(true);
  expect(
    isDurableSourceCursorTerminal(
      "six03",
      serializeDurableSourceCursor(closingState()),
    ),
  ).toBe(false);
}, 120_000);
