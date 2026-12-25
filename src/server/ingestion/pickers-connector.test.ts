import { expectVinplusRequestHeaders } from "./vinplus-request-headers.test-support";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Effect, Either } from "effect";
import { createHash } from "node:crypto";
import { soakPickersInventory } from "../../../scripts/soak-pickers";
import { connectorChunkMetrics } from "./connector-chunk";
import {
  streamPickersInventoryWithRequestGate,
  type PickersStreamResult,
} from "./pickers-connector";
import { PickersCoverageCursor } from "./pickers-coverage-cursor";
import { PICKERS_MAX_CURSOR_BYTES, PickersCursor } from "./pickers-cursor";
import {
  pickersSavedFixture,
  pickersTestConfig,
  pickersTestInventory,
  pickersTestOwner,
  pickersTestRecord,
  pickersTestSearch,
} from "./pickers-test-fixtures";
import { pickersHash } from "./pickers-parser";
import { fetchPickersInventory } from "./pickers-client";
import { validationRejectionKind } from "./ingestion-validation";
import {
  ProviderChunkClock,
  ProviderRefusedDeferred,
  ProviderTurnDeferred,
} from "./provider-chunk-clock";
import { runWithQueuedHost } from "./provider-host-test-support";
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

const fixture = pickersSavedFixture();
const identityGate = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect;
afterEach(() => {
  spyOn(globalThis, "fetch").mockRestore();
});

function transport(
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

async function run(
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

describe("Pickers frozen corpus through actual connector and cursor", () => {
  for (const budget of [4, 7, 16])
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
            vehiclesProcessed:
              sum.vehiclesProcessed + metrics.vehiclesProcessed,
            uniqueVehicles: sum.uniqueVehicles + metrics.uniqueVehicles,
            duplicateVehicles:
              sum.duplicateVehicles + metrics.duplicateVehicles,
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
      expect(result.maxCursorBytes).toBeLessThanOrEqual(
        PICKERS_MAX_CURSOR_BYTES,
      );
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
          requested: JSON.parse(
            PickersCursor.serialize(result.requestedCursor),
          ),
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
});

/** `rotated` adds that many native-only arrivals and public-API-only
 * departures, the shape of a yard row rotation the public API has not caught
 * up with yet. */
function smallFixture(count = 40, rotated = 0) {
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

test("missing enrichment is a counted reject and valid metadata failures retain presence", async () => {
  transport(undefined, smallFixture());
  const result = await run(16);
  expect(result.batches.flat()).toHaveLength(40);
  expect(result.chunks.at(-1)?.accounting).toEqual({
    recordsProcessed: 44,
    recordsRejected: 4,
    recordsExcluded: 0,
    duplicateVehicles: 0,
  });
  expect(result.chunks.at(-1)?.observedVins).toEqual([
    "1FADP3E23EL200002",
    "1FADP3E23EL200003",
  ]);
  if (result.cursor.phase !== "complete")
    throw new Error("Expected complete proof");
  expect(result.cursor.state.missing.map((entry) => entry.stock)).toEqual([
    "STK200001",
  ]);
});

test("cursor binds whole raw optionals, disposition, receipts, counters and terminal proof", async () => {
  transport(undefined, smallFixture());
  const result = await run(16);
  if (result.cursor.phase !== "complete")
    throw new Error("Expected complete proof");
  const original = result.cursor;
  const changes: ((cursor: typeof original) => void)[] = [
    (cursor) => {
      const entry = cursor.state.entries[0];
      if (!entry) throw new Error("Missing entry");
      entry.record.fields.daysInYard = ["literal", 987];
    },
    (cursor) => {
      const entry = cursor.state.entries[0];
      if (!entry) throw new Error("Missing entry");
      entry.nativeHash = "0".repeat(64);
    },
    (cursor) => {
      const entry = cursor.state.entries[0];
      if (!entry || entry.disposition.status !== "available")
        throw new Error("Missing available entry");
      entry.disposition.canonicalHash = "0".repeat(64);
    },
    (cursor) => {
      cursor.state.receipts.splice(1, 1);
    },
    (cursor) => {
      cursor.state.receipts.reverse();
    },
    (cursor) => {
      cursor.state.receipts.push(
        cursor.state.receipts[0] ??
          (() => {
            throw new Error("Missing receipt");
          })(),
      );
    },
    (cursor) => {
      cursor.state.requests--;
    },
    (cursor) => {
      cursor.state.queryOverlapOccurrences++;
    },
    (cursor) => {
      cursor.proof.presenceHash = "0".repeat(64);
    },
    (cursor) => {
      const row = cursor.state.native[0];
      if (!row) throw new Error("Missing native row");
      row.reference = ["literal", "changed"];
    },
  ];
  for (const change of changes) {
    const cursor = structuredClone(original);
    change(cursor);
    // Recomputing the outer hash must not bypass inner receipt/entry proof.
    cursor.progressHash = pickersHash({
      source: cursor.source,
      version: cursor.version,
      phase: cursor.phase,
      state: cursor.state,
      proof: cursor.proof,
    });
    expect(() => PickersCursor.serialize(cursor)).toThrow();
  }
  expect(() =>
    PickersCursor.parse(
      JSON.stringify({ source: "joliet", version: 1, phase: "start" }),
    ),
  ).toThrow();
  expect(PickersCursor.serialize(PickersCursor.initial)).toBe(
    '{"version":1,"phase":"start"}',
  );
  const wire = PickersCursor.serialize(original);
  expect(
    PickersCursor.parse(
      " ".repeat(PICKERS_MAX_CURSOR_BYTES - Buffer.byteLength(wire)) + wire,
    ),
  ).toEqual(original);
  expect(() =>
    PickersCursor.parse(" ".repeat(PICKERS_MAX_CURSOR_BYTES + 1)),
  ).toThrow("exceeds 1 MiB");
  expect(() =>
    PickersCursor.parse(
      JSON.stringify({ value: "é".repeat(PICKERS_MAX_CURSOR_BYTES / 2) }),
    ),
  ).toThrow("exceeds 1 MiB");
});

test("closing drift, exact-query drift and callback failure return no advanced checkpoint", async () => {
  const data = smallFixture();
  transport(undefined, data);
  const opening = await run(
    16,
    (chunk) => chunk.cursor.phase === "native-closing",
  );
  spyOn(globalThis, "fetch").mockRestore();
  const bad = {
    ...data,
    native: data.native.map((item) => ({
      ...item,
      closing: item.closing.replace("L4, 2.0L", "L4, 3.0L"),
      opening: item.opening.replace("L4, 2.0L", "L4, 3.0L"),
    })),
  };
  transport(undefined, bad);
  let callbacks = 0;
  const options = {
    startCursor: opening.cursor,
    maxPages: 16,
    onBatch: () =>
      Effect.sync(() => {
        callbacks++;
      }),
  };
  await expect(
    Effect.runPromise(
      streamPickersInventoryWithRequestGate(options, identityGate),
    ),
  ).rejects.toThrow("Closing native inventory changed");
  expect(callbacks).toBe(0);
  spyOn(globalThis, "fetch").mockRestore();
  transport(
    (raw, request) =>
      request.url === PICKERS_INVENTORY_URL && request.init?.method === "POST"
        ? raw.replace(
            '<img src="../PickersInventoryPhotos/STK100000.jpg">',
            '<img src="../PickersInventoryPhotos/STK100000.jpg?changed=1">',
          )
        : raw,
    data,
  );
  await expect(
    Effect.runPromise(
      streamPickersInventoryWithRequestGate(options, identityGate),
    ),
  ).rejects.toThrow("Closing native inventory changed");
  expect(callbacks).toBe(0);
  spyOn(globalThis, "fetch").mockRestore();
  transport(undefined, data);
  const closing = await Effect.runPromise(
    streamPickersInventoryWithRequestGate(options, identityGate),
  );
  spyOn(globalThis, "fetch").mockRestore();
  transport(
    (raw, request) =>
      request.url === PICKERS_SEARCH_URL
        ? raw.replace('"color":"BLACK"', '"color":"BLUE"')
        : raw,
    data,
  );
  await expect(
    Effect.runPromise(
      streamPickersInventoryWithRequestGate(
        { ...options, startCursor: closing.cursor },
        identityGate,
      ),
    ),
  ).rejects.toThrow("Repeated stock changed");
  expect(callbacks).toBe(0);
  spyOn(globalThis, "fetch").mockRestore();
  transport(undefined, data);
  await expect(
    Effect.runPromise(
      streamPickersInventoryWithRequestGate(
        {
          ...options,
          startCursor: closing.cursor,
          onBatch: () => Effect.fail(new Error("staging unavailable")),
        },
        identityGate,
      ),
    ),
  ).rejects.toThrow("staging unavailable");
  expect(closing.cursor.phase).toBe("bookends");
});

test("a yard that adds or edits a vehicle mid-crawl is transient drift, so the source retries the same day", async () => {
  const data = smallFixture();
  const arrival = {
    ...pickersTestRecord,
    stock: "STK300000",
    vin: "1FADP3E23EL300000",
  };
  const rejection = async (
    fixture: ReturnType<typeof smallFixture>,
  ): Promise<unknown> => {
    spyOn(globalThis, "fetch").mockRestore();
    transport(undefined, fixture);
    return run(16).then(
      () => {
        throw new Error("Expected a Pickers rejection");
      },
      (error: unknown) => error,
    );
  };
  const api = [
    ...Array.from({ length: 40 }, (_, index) => ({
      ...pickersTestRecord,
      stock: "STK" + String(100000 + index),
      vin: "1FADP3E23EL" + String(100000 + index),
    })),
    { ...pickersTestRecord, stock: "STK200000", vin: "invalid" },
    { ...pickersTestRecord, stock: "STK200002", vin: "1FADP3E23EL200002" },
    { ...pickersTestRecord, stock: "STK200003", vin: "1FADP3E23EL200003" },
  ];
  // The exact first query, repeated after the closing native reads, now
  // lists a vehicle that arrived during the crawl.
  const added = await rejection({
    ...data,
    firstBookend: pickersTestSearch([...api, arrival]),
  });
  expect(String(added)).toContain(
    "Exact query bookend introduced a new stock STK300000",
  );
  expect(validationRejectionKind(added)).toBe("transient");

  const edited = await rejection({
    ...data,
    firstBookend: data.firstBookend.replace(
      '"color":"BLACK"',
      '"color":"BLUE"',
    ),
  });
  expect(String(edited)).toContain("Repeated stock changed a whole record");
  expect(validationRejectionKind(edited)).toBe("transient");

  const closing = await rejection({
    ...data,
    native: data.native.map((item) => ({
      ...item,
      closing: item.closing.replace("L4, 2.0L", "L4, 3.0L"),
    })),
  });
  expect(String(closing)).toContain("Closing native inventory changed");
  expect(validationRejectionKind(closing)).toBe("transient");

  // The make directory changed in a native control read mid-traversal.
  const traversal = await rejection({
    ...data,
    native: data.native.map((item) => ({
      ...item,
      closing: item.closing.replace(
        '<option value="FORD">',
        '<option value="BMW">BMW</option><option value="FORD">',
      ),
    })),
  });
  expect(String(traversal)).toContain(
    "Native make directory changed during traversal",
  );
  expect(validationRejectionKind(traversal)).toBe("transient");
  // A drift retry is automatic, so the wrapper does not also ask a reader
  // to inspect the native source.
  for (const error of [added, edited, closing, traversal])
    expect(String(error)).not.toContain("Inspect the native source");
});

test("a resumed chunk that finds a changed make directory or location configuration is transient drift", async () => {
  const data = smallFixture();
  transport(undefined, data);
  const paused = await run(16, (chunk) => chunk.cursor.phase === "queries");
  const resumed = async (
    fixture: ReturnType<typeof smallFixture>,
  ): Promise<unknown> => {
    spyOn(globalThis, "fetch").mockRestore();
    transport(undefined, fixture);
    return Effect.runPromise(
      streamPickersInventoryWithRequestGate(
        {
          startCursor: paused.cursor,
          maxPages: 16,
          onBatch: () => Effect.void,
        },
        identityGate,
      ),
    ).then(
      () => {
        throw new Error("Expected a Pickers rejection");
      },
      (error: unknown) => error,
    );
  };
  const makes = await resumed({
    ...data,
    inventory: pickersTestInventory([], ["BMW", "FORD"]),
  });
  expect(String(makes)).toContain("Native make directory changed during crawl");
  expect(validationRejectionKind(makes)).toBe("transient");

  const config = await resumed({
    ...data,
    // The yard's own location still validates (the city is compared
    // trimmed) but its exact text, and so the bound hash, changed.
    config: data.config.replace('"city":"Texarkana "', '"city":"Texarkana"'),
  });
  expect(String(config)).toContain(
    "Public resolved location configuration changed during crawl",
  );
  expect(validationRejectionKind(config)).toBe("transient");
});

test("a stock that changes between two different queries stays a deterministic rejection", async () => {
  const data = smallFixture();
  const fiesta = {
    ...pickersTestRecord,
    model: "FIESTA",
    stock: "STK300001",
    vin: "1FADP3E23EL300001",
  };
  const focus = data.queries[0];
  if (!focus) throw new Error("Missing Focus query fixture");
  const repeated = {
    ...pickersTestRecord,
    stock: "STK100000",
    vin: "1FADP3E23EL100000",
    color: "BLUE",
  };
  const native = pickersTestInventory(
    [
      ...Array.from({ length: 40 }, (_, index) => ({
        ...pickersTestRecord,
        stock: "STK" + String(100000 + index),
        vin: "1FADP3E23EL" + String(100000 + index),
      })),
      fiesta,
    ],
    ["FORD"],
  );
  const pair = { make: "FORD", model: "FIESTA" };
  spyOn(globalThis, "fetch").mockRestore();
  transport(undefined, {
    ...data,
    native: [{ make: "FORD", opening: native, closing: native }],
    queries: [
      { pair, body: pickersTestSearch([fiesta, repeated], pair) },
      focus,
    ],
  });
  const error = await run(16).then(
    () => {
      throw new Error("Expected a Pickers rejection");
    },
    (failure: unknown) => failure,
  );
  expect(String(error)).toContain(
    "Repeated stock changed a whole record: STK100000",
  );
  expect(validationRejectionKind(error)).toBe("deterministic");
});

// The cursor validator rejects a checkpoint whose bookends lack their opening
// query receipts, so the connector's own !opening guard is defensive and
// unreachable; this covers the validator rejection that guards it.
test("the cursor validator rejects a checkpoint whose bookends lack their opening query receipts, deterministically, before any request", async () => {
  const data = smallFixture();
  transport(undefined, data);
  const closing = await run(16, (chunk) => chunk.cursor.phase === "bookends");
  if (closing.cursor.phase !== "bookends")
    throw new Error("Expected a bookend checkpoint");
  const { state } = closing.cursor;
  const broken: PickersCursor = {
    ...closing.cursor,
    state: {
      ...state,
      receipts: state.receipts.map((receipt) =>
        receipt.kind === "query" ? { ...receipt, index: 99 } : receipt,
      ),
    },
  };
  spyOn(globalThis, "fetch").mockRestore();
  const { calls } = transport(undefined, data);
  const error = await Effect.runPromise(
    streamPickersInventoryWithRequestGate(
      { startCursor: broken, maxPages: 16, onBatch: () => Effect.void },
      identityGate,
    ),
  ).then(
    () => {
      throw new Error("Expected a Pickers rejection");
    },
    (failure: unknown) => failure,
  );
  expect(String(error)).toContain("Pickers checkpoint");
  expect(validationRejectionKind(error)).toBe("deterministic");
  expect(calls).toEqual([]);
});

test("wrong year and wrong site fail before canonical callbacks", async () => {
  for (const replacement of [
    ['"year":2014', '"year":2013'],
    [
      '"yardLocation":"Pickers Texarkana"',
      '"yardLocation":"Tri-State Longview"',
    ],
  ]) {
    const [from, to] = replacement;
    if (!from || !to) throw new Error("Missing probe replacement");
    transport(
      (raw, request) =>
        request.url === PICKERS_SEARCH_URL ? raw.replace(from, to) : raw,
      smallFixture(),
    );
    await expect(run(16)).rejects.toThrow();
    spyOn(globalThis, "fetch").mockRestore();
  }
});

test("larger Pickers checkpoints compress without losing optional evidence or exceeding the wire cap", async () => {
  transport(
    (raw, request) =>
      request.url === PICKERS_SEARCH_URL
        ? raw.replaceAll(
            '"engine":null',
            '"engine":' + JSON.stringify("x".repeat(2048)),
          )
        : raw,
    smallFixture(500),
  );
  const result = await run(16);
  expect(result.cursor.phase).toBe("complete");
  const wire = PickersCursor.serialize(result.cursor);
  expect(Buffer.byteLength(wire)).toBeLessThanOrEqual(PICKERS_MAX_CURSOR_BYTES);
  expect(wire).toContain('"encoding":"gzip-base64"');
  expect(PickersCursor.parse(wire)).toEqual(result.cursor);
  if (result.cursor.phase !== "complete")
    throw new Error("Missing complete evidence");
  expect(result.cursor.state.entries[0]?.record.fields.engine).toEqual([
    "literal",
    "x".repeat(2048),
  ]);
}, 30_000);

test("tiny data budgets count resume guards and fail at the fixed HTTP ceiling", async () => {
  const records = Array.from({ length: 200 }, (_, index) => ({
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
  const mock = transport(undefined, {
    ...smallFixture(),
    native: [{ make: "FORD", opening: native, closing: native }],
    queries,
    firstBookend: first.body,
    lastBookend: last.body,
  });
  await expect(run(1)).rejects.toThrow("512 HTTP requests");
  expect(mock.calls).toHaveLength(512);
}, 120_000);

test("transport stops on redirects, denied responses, MIME, range, length and UTF-8 failures without retry", async () => {
  const probes = [
    () =>
      new Response("redirect", {
        status: 302,
        headers: { location: "https://example.invalid/" },
      }),
    () => new Response("denied", { status: 403 }),
    () => new Response("down", { status: 503 }),
    () =>
      new Response(fixture.inventory, {
        headers: { "content-type": "application/json" },
      }),
    () =>
      new Response(fixture.inventory, {
        headers: {
          "content-type": "text/html",
          "content-range": "bytes 0-99/200",
        },
      }),
    () =>
      new Response(fixture.inventory, {
        headers: { "content-type": "text/html", "content-length": "1" },
      }),
    () =>
      new Response(new Uint8Array([255]), {
        headers: { "content-type": "text/html" },
      }),
    () => {
      const response = new Response(fixture.inventory, {
        headers: { "content-type": "text/html" },
      });
      Object.defineProperty(response, "url", {
        value: "https://example.invalid/",
      });
      return response;
    },
  ];
  for (const probe of probes) {
    let redirect: RequestRedirect | undefined;
    let calls = 0;
    spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (_input: RequestInfo | URL, init?: RequestInit) => {
          calls++;
          redirect = init?.redirect;
          return probe();
        },
        { preconnect: () => {} },
      ),
    );
    await expect(
      Effect.runPromise(fetchPickersInventory(identityGate)),
    ).rejects.toThrow("prior inventory is preserved");
    expect(calls).toBe(1);
    expect<RequestRedirect | undefined>(redirect).toBe("manual");
    spyOn(globalThis, "fetch").mockRestore();
  }
  let calls = 0;
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async () => {
        calls++;
        return new Response("busy", { status: 429 });
      },
      { preconnect: () => {} },
    ),
  );
  // HTTP 429 defers the chunk through the shared client instead.
  const error = await Effect.runPromise(
    fetchPickersInventory(identityGate),
  ).then(
    () => null,
    (cause: unknown) => cause,
  );
  expect(ProviderChunkClock.deferralOf(error)).toBeInstanceOf(
    ProviderRefusedDeferred,
  );
  expect(calls).toBe(1);
  spyOn(globalThis, "fetch").mockRestore();
});

test("a complete empty selector records missing enrichment and reused valid VINs fail closed", async () => {
  const data = smallFixture(50);
  const extra = {
    ...pickersTestRecord,
    stock: "STK299999",
    model: "GHOST",
    vin: "1FADP3E23EL299999",
  };
  data.native = data.native.map((item) => ({
    ...item,
    opening: item.opening.replace(
      "</tr></table>",
      '</tr><tr><td>2014</td><td>FORD</td><td>GHOST</td><td></td><td></td><td></td><td></td><td><a href="../PickersInventoryPhotos/STK299999.jpg">photo</a></td></tr></table>',
    ),
    closing: item.closing.replace(
      "</tr></table>",
      '</tr><tr><td>2014</td><td>FORD</td><td>GHOST</td><td></td><td></td><td></td><td></td><td><a href="../PickersInventoryPhotos/STK299999.jpg">photo</a></td></tr></table>',
    ),
  }));
  const empty = {
    pair: { make: extra.make, model: extra.model },
    body: pickersTestSearch([], { make: extra.make, model: extra.model }),
  };
  data.queries.push(empty);
  data.lastBookend = empty.body;
  transport(undefined, data);
  const result = await run(16);
  if (result.cursor.phase !== "complete")
    throw new Error("Expected empty-selector terminal proof");
  expect(result.cursor.state.missing.map((entry) => entry.stock)).toEqual([
    "STK200001",
    extra.stock,
  ]);
  expect(
    result.cursor.state.receipts.find(
      (receipt) => receipt.kind === "query" && receipt.index === 1,
    )?.members,
  ).toEqual([]);
  spyOn(globalThis, "fetch").mockRestore();
  transport(
    (raw, request) =>
      request.url === PICKERS_SEARCH_URL
        ? raw.replace('"vin":"1FADP3E23EL100001"', '"vin":"1FADP3E23EL100000"')
        : raw,
    smallFixture(),
  );
  await expect(run(16)).rejects.toThrow(
    "Distinct stocks reuse one valid identity",
  );
});

test("read-only soak roundtrips terminal-only chunks and rejects a bad donor ratio", async () => {
  transport(undefined, smallFixture());
  let vehicles = 0;
  const result = await soakPickersInventory((cursor, maxPages) =>
    Effect.runPromise(
      streamPickersInventoryWithRequestGate(
        {
          startCursor: cursor,
          maxPages,
          onBatch: (batch) =>
            Effect.sync(() => {
              vehicles += batch.length;
            }),
        },
        identityGate,
      ),
    ),
  );
  expect(result.status).toBe("complete");
  expect(result.pagesProcessed).toBe(5);
  expect(result.count).toBe(40);
  expect(vehicles).toBe(40);
  spyOn(globalThis, "fetch").mockRestore();
  transport(undefined, smallFixture(1));
  const invalid = await run(16).then(
    () => {
      throw new Error("Expected a Pickers rejection");
    },
    (error: unknown) => error,
  );
  expect(String(invalid)).toContain(
    "4 rejected of 5 unique stocks exceeds the unchanged 10% rejection limit",
  );
  expect(validationRejectionKind(invalid)).toBe("deterministic");
});

// Production 12-02 Longview: rows 34 and 36 were rotated on 12-01. The
// public API still listed 24 departed cars and lacked 28 arrivals, so 98 of
// 901 stocks (10.9%) were rejected though only 44 had invalid fields (4.9%).
// Hours later the API listed the arrivals and dropped the departures.
test("a rejection limit crossed only by native and public API disagreement is transient lag, so the source retries the same day", async () => {
  transport(undefined, smallFixture(40, 2));
  const lag = await run(16).then(
    () => {
      throw new Error("Expected a Pickers rejection");
    },
    (error: unknown) => error,
  );
  expect(String(lag)).toContain(
    "8 rejected of 48 unique stocks exceeds the unchanged 10% rejection limit: 3 native stocks absent from the public API, 3 public API stocks absent from the native inventory, 2 with invalid required fields",
  );
  expect(validationRejectionKind(lag)).toBe("transient");
});

test("callbacks can consume their inputs without changing terminal accounting or shared yard metadata", async () => {
  transport(undefined, smallFixture());
  const opening = await run(16, (chunk) => chunk.cursor.phase === "bookends");
  const result = await Effect.runPromise(
    streamPickersInventoryWithRequestGate(
      {
        startCursor: opening.cursor,
        maxPages: 16,
        onBatch: (vehicles) =>
          Effect.sync(() => {
            const first = vehicles[0];
            if (first) first.model = "consumer edit";
            vehicles.splice(0);
          }),
        onYards: (yards) =>
          Effect.sync(() => {
            Object.assign(yards[0] ?? {}, {
              city: "consumer edit",
              lat: 0,
              lng: 0,
            });
          }),
      },
      identityGate,
    ),
  );
  expect(result.count).toBe(40);
  expect(result.accounting).toEqual({
    recordsProcessed: 44,
    recordsRejected: 4,
    recordsExcluded: 0,
    duplicateVehicles: 0,
  });
  expect(PICKERS_YARD.city).toBe("Texarkana");
  expect(PICKERS_YARD.lat).toBe(33.42952);
  expect(() => PickersCursor.serialize(result.cursor)).not.toThrow();
});

test("repeated Pickers rows may change only the derived daysInYard counter", async () => {
  let calls = 0;
  transport((raw, request) => {
    if (request.url !== PICKERS_SEARCH_URL) return raw;
    calls++;
    return raw.replace(
      /"sourceSystem":"crush"/g,
      '"sourceSystem":"crush","daysInYard":' + calls,
    );
  }, smallFixture());
  const result = await run(16);
  expect(result.chunks.at(-1)?.status).toBe("complete");
  if (result.cursor.phase !== "complete")
    throw new Error("Missing terminal evidence");
  expect(result.cursor.state.entries[0]?.record.fields.daysInYard).toEqual([
    "literal",
    1,
  ]);
});

for (const [before, after] of [
  ['"color":"BLACK"', '"color":"BLUE"'],
  ['"model":"FOCUS"', '"model":"CHANGED"'],
  ['"vin":"1FADP3E23EL100000"', '"vin":"1FADP3E23EL100001"'],
] as const) {
  test(`repeated Pickers rows still reject a change to ${before}`, async () => {
    let calls = 0;
    transport((raw, request) => {
      if (request.url !== PICKERS_SEARCH_URL || ++calls === 1) return raw;
      const changed = raw.replace(before, after);
      expect(changed).not.toBe(raw);
      return changed;
    }, smallFixture());
    await expect(run(16)).rejects.toThrow(
      "Repeated stock changed a whole record",
    );
  });
}

test("coverage envelopes compress a valid checkpoint just below the inner 1 MiB limit", async () => {
  const target = PICKERS_MAX_CURSOR_BYTES - 8;
  const data = smallFixture(450);
  const capture = async (padding: number) => {
    spyOn(globalThis, "fetch").mockRestore();
    transport((raw) => {
      let remaining = padding;
      return raw.replaceAll("L4, 2.0L", () => {
        const size = Math.min(2048, remaining);
        remaining -= size;
        return "x".repeat(size);
      });
    }, data);
    return (await run(1, (chunk) => chunk.cursor.phase === "queries")).cursor;
  };
  const plainSize = (cursor: PickersCursor) =>
    Buffer.byteLength(
      JSON.stringify(
        Object.fromEntries(
          Object.entries(cursor).filter(([key]) => key !== "source"),
        ),
      ),
    );
  let padding = 0;
  let cursor = await capture(padding);
  for (
    let attempt = 0;
    attempt < 3 && plainSize(cursor) !== target;
    attempt++
  ) {
    padding += target - plainSize(cursor);
    cursor = await capture(padding);
  }
  expect(plainSize(cursor)).toBe(target);
  expect(Buffer.byteLength(PickersCursor.serialize(cursor))).toBe(target);
  const coverage: PickersCoverageCursor = {
    source: "pickers",
    version: 2,
    phase: "yard",
    siteCode: "pickers-texarkana",
    cursor,
  };
  const wire = PickersCoverageCursor.serialize(coverage);
  expect(Buffer.byteLength(wire)).toBeLessThanOrEqual(PICKERS_MAX_CURSOR_BYTES);
  expect(PickersCoverageCursor.parse(wire)).toEqual(coverage);
}, 15000);

/** One Ford make with six single-record public queries. */
function queuedTransport() {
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

const pickersChunk = (cursor: PickersCursor, batches: unknown[][] = []) =>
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

const reparse = (result: PickersStreamResult) =>
  PickersCursor.parse(PickersCursor.serialize(result.cursor));

test("Pickers keeps advancing when every VinPlus request waits minutes for a shared host turn", async () => {
  // Production VinPlus queue on 2026-11-19: about 20 sources shared one lease,
  // so each config and search waited about 150 s for its turn. A resumed
  // query chunk needs its config guard and a search before it can advance.
  const mock = queuedTransport();
  let cursor: PickersCursor = PickersCursor.initial;
  const pages: number[] = [];
  const batches: PickersCanonicalVehicle[][] = [];
  while (cursor.phase !== "complete") {
    const chunk = await runWithQueuedHost(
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
      ),
      { turnWaitMs: 150_000 },
    );
    if (Either.isLeft(chunk.result)) throw chunk.result.left;
    pages.push(chunk.result.right.pagesProcessed);
    cursor = PickersCursor.parse(
      PickersCursor.serialize(chunk.result.right.cursor),
    );
    // Every chunk returns its checkpoint and releases each lease in time.
    expect(chunk.elapsedMs).toBeLessThanOrEqual(6 * 60_000);
    expect(chunk.turns.every((turn) => turn.releasedAt !== null)).toBe(true);
  }
  // Native opening, three query chunks of two turns, native closing, then one
  // chunk per bookend: the second bookend's turn ends too late for the closing
  // owner and app reads to end by the chunk's horizon.
  expect(pages).toEqual([1, 2, 2, 2, 1, 1, 1]);
  expect(batches).toHaveLength(1);
  expect(batches[0]).toHaveLength(6);
  // A turn too late for the closing reads makes no request.
  expect(cursor.state.requests).toBe(mock.calls.length);
}, 120_000);

test("a resumed chunk still validates its prefetched first search after its turn outlasts the 155 s soft check", async () => {
  queuedTransport();
  const opening = await Effect.runPromise(pickersChunk(PickersCursor.initial));
  const cursor = reparse(opening);
  expect(cursor).toMatchObject({ phase: "queries", next: 0 });
  // The config and first search share one turn; in production its queue wait
  // passes the wall-clock soft check before the first control runs.
  const real = Date.now.bind(Date);
  let queued = false;
  const fetch = globalThis.fetch;
  globalThis.fetch = Object.assign(
    (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === PICKERS_CONFIG_URL) queued = true;
      return fetch(input, init);
    },
    { preconnect: fetch.preconnect },
  );
  const now = spyOn(Date, "now").mockImplementation(
    () => real() + (queued ? 160_000 : 0),
  );
  try {
    const resumed = await Effect.runPromise(pickersChunk(cursor));
    expect(resumed.pagesProcessed).toBe(1);
    expect(reparse(resumed)).toMatchObject({ phase: "queries", next: 1 });
  } finally {
    now.mockRestore();
    globalThis.fetch = fetch;
  }
}, 60_000);

test("a late VinPlus turn defers or checkpoints instead of starting Pickers origin requests that cannot end before the chunk's horizon", async () => {
  const mock = queuedTransport();
  const origin = () =>
    mock.calls.filter(
      (call) =>
        !call.url.startsWith(PICKERS_CONFIG_URL.split("/api/")[0] ?? ""),
    ).length;
  // A start chunk whose config turn arrives at about 326 s defers without a
  // native make control.
  const start = await runWithQueuedHost(pickersChunk(PickersCursor.initial), {
    turnWaitMs: 325_000,
  });
  expect(Either.isLeft(start.result) && start.result.left).toBeInstanceOf(
    ProviderTurnDeferred,
  );
  expect(mock.calls.some((call) => call.init?.method === "POST")).toBe(false);
  // The turn gave up its place instead of spending a VinPlus read.
  expect(start.turns).toHaveLength(0);
  // Reach the bookends without a queue.
  let cursor: PickersCursor = PickersCursor.initial;
  while (cursor.phase !== "bookends")
    cursor = reparse(await Effect.runPromise(pickersChunk(cursor)));
  expect(cursor.next).toBe(0);
  // The last bookend's turn arrives too late for the closing owner and app
  // reads, so the chunk checkpoints after the first bookend.
  let before = origin();
  const late = await runWithQueuedHost(pickersChunk(cursor), {
    turnWaitMs: (turn) => (turn === 0 ? 1_000 : 320_000),
  });
  if (Either.isLeft(late.result)) throw late.result.left;
  expect(late.result.right.status).toBe("paused");
  expect(late.result.right.pagesProcessed).toBe(1);
  expect(late.turns).toHaveLength(1);
  cursor = reparse(late.result.right);
  expect(cursor).toMatchObject({ phase: "bookends", next: 1 });
  // Only the resumed native form guard, before the turn.
  expect(origin() - before).toBe(1);
  // Resumed at the last bookend, a late turn defers the chunk.
  before = origin();
  const deferred = await runWithQueuedHost(pickersChunk(cursor), {
    turnWaitMs: 325_000,
  });
  expect(Either.isLeft(deferred.result) && deferred.result.left).toBeInstanceOf(
    ProviderTurnDeferred,
  );
  expect(deferred.turns).toHaveLength(0);
  expect(origin() - before).toBe(1);
  // A timely turn completes the crawl from the same checkpoint.
  const batches: unknown[][] = [];
  const done = await runWithQueuedHost(pickersChunk(cursor, batches), {
    turnWaitMs: 1_000,
  });
  if (Either.isLeft(done.result)) throw done.result.left;
  expect(done.result.right.status).toBe("complete");
  expect(batches).toHaveLength(1);
  expect(batches[0]).toHaveLength(6);
}, 120_000);

test("a VinPlus turn granted in time whose requests run long defers or checkpoints instead of starting Pickers origin requests that cannot end before the chunk's horizon", async () => {
  // Each turn arrives inside its wait budget, but its VinPlus requests take
  // 19 s each against a 5 s estimate, so the Pickers origin reads after it no
  // longer fit before the chunk's turn horizon.
  const mock = queuedTransport();
  const vinplus = PICKERS_CONFIG_URL.split("/api/")[0] ?? "";
  const origin = () =>
    mock.calls.filter((call) => !call.url.startsWith(vinplus)).length;
  const slow = {
    requestMs: (url: string) => (url.startsWith(vinplus) ? 19_000 : 0),
  };
  // A start chunk's config turn arrives at about 300 s and ends at about
  // 322 s: no native make control fits.
  const start = await runWithQueuedHost(pickersChunk(PickersCursor.initial), {
    turnWaitMs: 300_000,
    ...slow,
  });
  expect(Either.isLeft(start.result) && start.result.left).toBeInstanceOf(
    ProviderTurnDeferred,
  );
  expect(start.turns).toHaveLength(1);
  expect(mock.calls.some((call) => call.init?.method === "POST")).toBe(false);
  let cursor: PickersCursor = PickersCursor.initial;
  while (cursor.phase !== "bookends")
    cursor = reparse(await Effect.runPromise(pickersChunk(cursor)));
  expect(cursor.next).toBe(0);
  // After the first bookend, the last bookend's turn arrives at about 281 s
  // and ends at about 302 s: the closing owner and app reads do not fit, so
  // the chunk checkpoints after the first bookend.
  let before = origin();
  const advanced = await runWithQueuedHost(pickersChunk(cursor), {
    turnWaitMs: (turn) => (turn === 0 ? 1_000 : 238_000),
    ...slow,
  });
  if (Either.isLeft(advanced.result)) throw advanced.result.left;
  expect(advanced.result.right.pagesProcessed).toBe(1);
  expect(advanced.turns).toHaveLength(2);
  cursor = reparse(advanced.result.right);
  expect(cursor).toMatchObject({ phase: "bookends", next: 1 });
  // Only the resumed native form guard.
  expect(origin() - before).toBe(1);
  // Resumed at the last bookend, the config and search turn arrives at about
  // 271 s and ends at about 313 s: the chunk defers.
  before = origin();
  const deferred = await runWithQueuedHost(pickersChunk(cursor), {
    turnWaitMs: 270_000,
    ...slow,
  });
  expect(Either.isLeft(deferred.result) && deferred.result.left).toBeInstanceOf(
    ProviderTurnDeferred,
  );
  expect(deferred.turns).toHaveLength(1);
  expect(origin() - before).toBe(1);
  // A timely turn completes the crawl from the same checkpoint.
  const done = await runWithQueuedHost(pickersChunk(cursor), {
    turnWaitMs: 1_000,
    ...slow,
  });
  if (Either.isLeft(done.result)) throw done.result.left;
  expect(done.result.right.status).toBe("complete");
}, 120_000);
