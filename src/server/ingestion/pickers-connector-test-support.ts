import { expectVinplusRequestHeaders } from "./vinplus-request-headers.test-support";
import { expect, spyOn, test } from "bun:test";
import { Effect } from "effect";
import { createHash } from "node:crypto";
import { connectorChunkMetrics } from "./connector-chunk";
import {
  streamPickersInventoryWithRequestGate,
  type PickersStreamResult,
} from "./pickers-connector";
import { PICKERS_MAX_CURSOR_BYTES, PickersCursor } from "./pickers-cursor";
import {
  pickersSavedFixture,
  pickersTestConfig,
  pickersTestInventory,
  pickersTestOwner,
  pickersTestRecord,
  pickersTestSearch,
} from "./pickers-test-fixtures";
import type { VinplusRecord } from "./vinplus-protocol";
import type { PickersCanonicalVehicle } from "./pickers-transform";
import {
  PICKERS_APP_URL,
  PICKERS_CONFIG_URL,
  PICKERS_INVENTORY_URL,
  PICKERS_ORIGIN,
  PICKERS_SEARCH_URL,
  PICKERS_YARD,
} from "./pickers-yard-metadata";

export const fixture = pickersSavedFixture();
export const identityGate = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect;

export function transport(
  change?: (
    raw: string,
    request: { url: string; init?: RequestInit },
  ) => string,
  data = fixture,
) {
  const makes = new Map(data.native.map((item) => [item.make, item]));
  const pairs = new Map(
    data.queries.map((item) => [
      JSON.stringify([item.pair.make, item.pair.model]),
      item.body,
    ]),
  );
  const nativeHits = new Map<string, number>();
  const queries = new Map<string, number>();
  const calls: { url: string; init?: RequestInit }[] = [];
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        calls.push({ url, init });
        expect(init?.redirect).toBe("manual");
        expectVinplusRequestHeaders(input, init, PICKERS_APP_URL);
        let raw: string | undefined;
        let mime = "text/html";
        if (url === PICKERS_ORIGIN + "/") raw = data.owner;
        else if (url === PICKERS_APP_URL) raw = data.app;
        else if (url === PICKERS_CONFIG_URL) {
          raw = data.config;
          mime = "application/json";
        } else if (url === PICKERS_INVENTORY_URL) {
          if (init?.method === "POST") {
            if (typeof init.body !== "string")
              throw new Error("Native form body must be literal");
            const form = new URLSearchParams(init.body);
            expect(form.get("VehicleModel")).toBe("");
            const make = form.get("VehicleMake") ?? "";
            const count = nativeHits.get(make) ?? 0;
            nativeHits.set(make, count + 1);
            raw =
              count === 0 ? makes.get(make)?.opening : makes.get(make)?.closing;
          } else raw = data.inventory;
        } else if (url === PICKERS_SEARCH_URL) {
          mime = "application/json";
          if (typeof init?.body !== "string")
            throw new Error("Public payload must be JSON");
          const payload: unknown = JSON.parse(init.body);
          const query = data.queries.find(
            (item) =>
              init.body ===
              JSON.stringify({
                yard_id: "tri_state_iron_metal",
                year_min: null,
                year_max: null,
                ...item.pair,
                language: "en",
                location_id: "pickers_texarkana",
              }),
          );
          if (!query)
            throw new Error(
              "Unexpected or sibling public payload " + JSON.stringify(payload),
            );
          const key = JSON.stringify([query.pair.make, query.pair.model]);
          const count = queries.get(key) ?? 0;
          queries.set(key, count + 1);
          raw =
            count && query === data.queries[0]
              ? data.firstBookend
              : count && query === data.queries.at(-1)
                ? data.lastBookend
                : pairs.get(key);
        }
        if (raw === undefined) throw new Error("No saved response for " + url);
        const body = change ? change(raw, { url, init }) : raw;
        return new Response(body, {
          status: 200,
          headers: {
            "content-type": mime,
            "content-length": String(Buffer.byteLength(body)),
          },
        });
      },
      { preconnect: () => {} },
    ),
  );
  return { calls, queries };
}

export async function run(
  budget: number,
  stop?: (result: PickersStreamResult) => boolean,
) {
  let cursor: PickersCursor = PickersCursor.initial;
  const chunks: PickersStreamResult[] = [];
  const batches: PickersCanonicalVehicle[][] = [];
  const checkpoints: {
    phase: PickersCursor["phase"];
    bytes: number;
    requests: number;
    responseBytes: number;
  }[] = [];
  let yards = 0,
    maxCursorBytes = 0;
  for (let chunk = 0; chunk < 300; chunk++) {
    const requestedCursor = cursor;
    const result = await Effect.runPromise(
      streamPickersInventoryWithRequestGate(
        {
          startCursor: cursor,
          maxPages: budget,
          onBatch: (vehicles) =>
            Effect.sync(() => {
              batches.push(vehicles);
            }),
          onYards: () =>
            Effect.sync(() => {
              yards++;
            }),
        },
        identityGate,
      ),
    );
    chunks.push(result);
    const serialized = PickersCursor.serialize(result.cursor);
    maxCursorBytes = Math.max(maxCursorBytes, Buffer.byteLength(serialized));
    checkpoints.push({
      phase: result.cursor.phase,
      bytes: Buffer.byteLength(serialized),
      requests:
        result.cursor.phase === "start" ? 0 : result.cursor.state.requests,
      responseBytes:
        result.cursor.phase === "start" ? 0 : result.cursor.state.bytes,
    });
    cursor = PickersCursor.parse(serialized);
    if (result.status === "paused") {
      expect(result.count).toBe(0);
      expect(result.observedVins).toEqual([]);
      expect(result.accounting).toEqual({
        recordsProcessed: 0,
        recordsRejected: 0,
        recordsExcluded: 0,
        duplicateVehicles: 0,
      });
      expect(batches.length).toBe(0);
      expect(yards).toBe(0);
    }
    if (result.status === "complete" || stop?.(result))
      return {
        chunks,
        batches,
        yards,
        maxCursorBytes,
        cursor,
        checkpoints,
        requestedCursor,
      };
  }
  throw new Error("Replay exceeded finite chunk bound");
}

/** One replay of the frozen corpus at a chunk budget. Each budget crosses
 * different checkpoints, so no two replays can share a run. */
export function testPickersCorpus(budget: number) {
  test("terminal-only donor accounting, budget " + budget, async () => {
    const mock = transport();
    const result = await run(budget);
    expect(result.cursor.phase).toBe("complete");
    expect(result.batches.length).toBe(1);
    expect(result.batches[0]?.length).toBe(540);
    expect(result.yards).toBe(1);
    const totals = result.chunks
      .map((chunk) => connectorChunkMetrics(chunk, chunk.count))
      .reduce(
        (sum, metrics) => ({
          vehiclesProcessed: sum.vehiclesProcessed + metrics.vehiclesProcessed,
          uniqueVehicles: sum.uniqueVehicles + metrics.uniqueVehicles,
          duplicateVehicles: sum.duplicateVehicles + metrics.duplicateVehicles,
          rejectedVehicles: sum.rejectedVehicles + metrics.rejectedVehicles,
        }),
        {
          vehiclesProcessed: 0,
          uniqueVehicles: 0,
          duplicateVehicles: 0,
          rejectedVehicles: 0,
        },
      );
    expect(totals).toEqual({
      vehiclesProcessed: 567,
      uniqueVehicles: 540,
      duplicateVehicles: 0,
      rejectedVehicles: 27,
    });
    expect(result.chunks.at(-1)?.observedVins?.length).toBe(11);
    expect(
      result.chunks.reduce((sum, chunk) => sum + chunk.pagesProcessed, 0),
    ).toBe(267);
    expect(result.maxCursorBytes).toBeLessThanOrEqual(PICKERS_MAX_CURSOR_BYTES);
    if (result.cursor.phase !== "complete")
      throw new Error("Missing terminal proof");
    expect(result.cursor.state.requests).toBe(mock.calls.length);
    expect(result.cursor.state.rawSelectorOccurrences).toBe(659);
    expect(result.cursor.state.queryOverlapOccurrences).toBe(92);
    expect(mock.queries.size).toBe(197);
    expect(result.cursor.proof.processed).toBe(567);
    const output = process.env.PICKERS_REPLAY_EVIDENCE_DIR;
    if (output) {
      const files: Record<string, { bytes: number; sha256: string }> = {};
      for (const [name, value] of Object.entries({
        canonical: result.batches.flat(),
        presence: result.chunks.at(-1)?.observedVins,
        yard: PICKERS_YARD,
        cursor: JSON.parse(PickersCursor.serialize(result.cursor)),
        requested: JSON.parse(PickersCursor.serialize(result.requestedCursor)),
        terminal: result.chunks.at(-1),
      })) {
        const content =
          (name === "cursor"
            ? PickersCursor.serialize(result.cursor)
            : name === "requested"
              ? PickersCursor.serialize(result.requestedCursor)
              : name === "terminal"
                ? JSON.stringify(value)
                : JSON.stringify(value, null, 2)) + "\n";
        const path = "budget-" + budget + "-" + name + ".json";
        await Bun.write(output + "/" + path, content);
        files[path] = {
          bytes: Buffer.byteLength(content),
          sha256: createHash("sha256").update(content).digest("hex"),
        };
      }
      const report = {
        budget,
        liveHttp: 0,
        files,
        chunks: result.chunks.length,
        dataControls: result.chunks.reduce(
          (sum, chunk) => sum + chunk.pagesProcessed,
          0,
        ),
        checkpoints: result.checkpoints,
        maxCursorBytes: result.maxCursorBytes,
        terminalCursorBytes: Buffer.byteLength(
          PickersCursor.serialize(result.cursor),
        ),
        requests: mock.calls.length,
        totals,
        excluded: result.chunks.reduce(
          (sum, chunk) => sum + (chunk.accounting?.recordsExcluded ?? 0),
          0,
        ),
        callbacks: { batches: result.batches.length, yards: result.yards },
        presence: result.chunks.at(-1)?.observedVins?.length,
        chunksProjection: result.chunks.map((chunk) => ({
          phase: chunk.cursor.phase,
          count: chunk.count,
          pagesProcessed: chunk.pagesProcessed,
          accounting: chunk.accounting,
          presence: chunk.observedVins?.length,
        })),
      };
      await Bun.write(
        output + "/budget-" + budget + "-report.json",
        JSON.stringify(report, null, 2) + "\n",
      );
    }
  }, 120_000);
}

/** `rotated` adds that many native-only arrivals and public-API-only
 * departures, the shape of a yard row rotation the public API has not caught
 * up with yet. */
export function smallFixture(count = 40, rotated = 0) {
  const good = Array.from({ length: count }, (_, index) => ({
    ...pickersTestRecord,
    stock: "STK" + String(100000 + index),
    vin: "1FADP3E23EL" + String(100000 + index),
  }));
  const arrivals = Array.from({ length: rotated }, (_, index) => ({
    ...pickersTestRecord,
    stock: "STK" + String(400000 + index),
    vin: "1FADP3E23EL" + String(400000 + index),
  }));
  const departures = Array.from({ length: rotated }, (_, index) => ({
    ...pickersTestRecord,
    stock: "STK" + String(500000 + index),
    vin: "1FADP3E23EL" + String(500000 + index),
  }));
  const invalid = { ...pickersTestRecord, stock: "STK200000", vin: "invalid" };
  const missing = {
    ...pickersTestRecord,
    stock: "STK200001",
    vin: "1FADP3E23EL200001",
  };
  const metadata = {
    ...pickersTestRecord,
    stock: "STK200002",
    vin: "1FADP3E23EL200002",
  };
  const quarantined = {
    ...pickersTestRecord,
    stock: "STK200003",
    vin: "1FADP3E23EL200003",
  };
  const native: VinplusRecord[] = [
    ...good,
    invalid,
    missing,
    { ...metadata, model: "" },
    ...arrivals,
  ];
  const api = [...good, invalid, metadata, quarantined, ...departures];
  const opening = pickersTestInventory(native, ["FORD"]);
  const body = pickersTestSearch(api);
  return {
    ...fixture,
    owner: pickersTestOwner,
    config: pickersTestConfig,
    inventory: pickersTestInventory([], ["FORD"]),
    native: [{ make: "FORD", opening, closing: opening }],
    queries: [{ pair: { make: "FORD", model: "FOCUS" }, body }],
    firstBookend: body,
    lastBookend: body,
  };
}

/** One Ford make with six single-record public queries. */
export function queuedTransport() {
  const records = Array.from({ length: 6 }, (_, index) => ({
    ...pickersTestRecord,
    stock: "STK" + String(100000 + index),
    vin: "1FADP3E23EL" + String(100000 + index),
    model: "MODEL" + String(index).padStart(3, "0"),
  }));
  const native = pickersTestInventory(records, ["FORD"]);
  const queries = records.map((record) => ({
    pair: { make: record.make, model: record.model },
    body: pickersTestSearch([record], {
      make: record.make,
      model: record.model,
    }),
  }));
  const first = queries[0],
    last = queries.at(-1);
  if (!first || !last) throw new Error("Missing finite selector endpoints");
  return transport(undefined, {
    ...smallFixture(),
    native: [{ make: "FORD", opening: native, closing: native }],
    queries,
    firstBookend: first.body,
    lastBookend: last.body,
  });
}

export const pickersChunk = (
  cursor: PickersCursor,
  batches: unknown[][] = [],
) =>
  streamPickersInventoryWithRequestGate(
    {
      startCursor: cursor,
      maxPages: 16,
      onBatch: (vehicles) =>
        Effect.sync(() => {
          batches.push(vehicles);
        }),
    },
    identityGate,
  );

export const reparse = (result: PickersStreamResult) =>
  PickersCursor.parse(PickersCursor.serialize(result.cursor));
