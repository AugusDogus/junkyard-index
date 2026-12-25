import { afterEach, expect, spyOn, test } from "bun:test";
import { Effect } from "effect";
import { soakPickersInventory } from "../../../scripts/soak-pickers";
import { streamPickersInventoryWithRequestGate } from "./pickers-connector";
import { PickersCoverageCursor } from "./pickers-coverage-cursor";
import { PICKERS_MAX_CURSOR_BYTES, PickersCursor } from "./pickers-cursor";
import {
  pickersTestInventory,
  pickersTestRecord,
  pickersTestSearch,
} from "./pickers-test-fixtures";
import { pickersHash } from "./pickers-parser";
import { fetchPickersInventory } from "./pickers-client";
import { validationRejectionKind } from "./ingestion-validation";
import {
  ProviderChunkClock,
  ProviderRefusedDeferred,
} from "./provider-chunk-clock";
import {
  PICKERS_INVENTORY_URL,
  PICKERS_SEARCH_URL,
  PICKERS_YARD,
} from "./pickers-yard-metadata";
import {
  fixture,
  identityGate,
  transport,
  run,
  smallFixture,
} from "./pickers-connector-test-support";

afterEach(() => {
  spyOn(globalThis, "fetch").mockRestore();
});

let smallRun: ReturnType<typeof run> | undefined;
/** The default small fixture's finished run. Two tests inspect the same run;
 * each gets its own deep copy. */
async function completedSmallRun() {
  if (!smallRun) {
    transport(undefined, smallFixture());
    smallRun = run(16);
  }
  return structuredClone(await smallRun);
}

test("missing enrichment is a counted reject and valid metadata failures retain presence", async () => {
  const result = await completedSmallRun();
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
  const result = await completedSmallRun();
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
