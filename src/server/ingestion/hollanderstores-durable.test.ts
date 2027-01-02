import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { retainHollanderCheckpoint } from "./hollanderstores-native-checkpoint";
import { expect, test } from "bun:test";
import { Effect } from "effect";
import {
  HollanderstoresDurableCursor,
  hollanderstoresPreservedYards,
  hollanderstoresYardChecks,
} from "./hollanderstores-durable-cursor";
import { HollanderstoresProviderError } from "./hollanderstores-client";
import { HOLLANDERSTORES_YARDS } from "./hollanderstores-yard-metadata";
import {
  HOLLANDERSTORES_DECODING_MAX_PAGES,
  hollanderstoresChunkPages,
  streamHollanderstoresDurableInventory,
} from "./hollanderstores-durable";
import { streamHollanderstoresInventory } from "./hollanderstores-connector";
import { HollanderstoresCursor } from "./hollanderstores-cursor";
import { hollanderstoresFixture } from "./hollanderstores-test-fixtures";
import { IngestionSnapshotStore } from "./ingestion-snapshot-store";

test("a Hollander checkpoint resumes from its saved blob and fails once the blob is gone", async () => {
  const store = IngestionSnapshotStore.memory();
  const load = async (path: string) => (await store.load(path)).checkpointState;
  const result = await Effect.runPromise(
    streamHollanderstoresDurableInventory(
      {
        startCursor: HollanderstoresDurableCursor.initial(),
        loadState: load,
        onBatch: () => Effect.die("Partial census must not publish"),
        readPage: (yard) => Effect.succeed(hollanderstoresFixture(yard.code)),
      },
      (options) =>
        streamHollanderstoresInventory({
          ...options,
          decodeBatch: () => Effect.die("Opening census must not decode"),
        }),
    ),
  );
  expect(result.status).toBe("paused");
  expect(result.count).toBe(0);
  expect(result.cursor.requests).toBe(1);
  const statePath = await store.put({
    runId: "hollander-snapshot",
    source: "hollanderstores",
    chunk: {
      vehicles: [],
      observedVins: [],
      checkpointState: result.checkpointState,
    },
  });
  const saved = { ...result.cursor, statePath };
  expect(Buffer.byteLength(JSON.stringify(saved))).toBeLessThan(2048);
  const state = await HollanderstoresDurableCursor.load(saved, load);
  expect(state.pages).toHaveLength(1);
  expect(state).toEqual(result.checkpointState);
  await store.delete(store.pathnames());
  await expect(HollanderstoresDurableCursor.load(saved, load)).rejects.toThrow(
    "missing",
  );
});

test("Hollander references reject legacy, corrupt, missing and substituted census state", async () => {
  const initial = HollanderstoresCursor.initial();
  expect(() =>
    HollanderstoresDurableCursor.fromWire(
      HollanderstoresCursor.serialize(initial),
    ),
  ).toThrow();
  const result = await Effect.runPromise(
    streamHollanderstoresInventory({
      readPage: (yard) => Effect.succeed(hollanderstoresFixture(yard.code)),
      decodeBatch: () => Effect.die("Opening census must not decode"),
      onBatch: () => Effect.die("Partial census must not publish"),
    }),
  );
  const wire = HollanderstoresCursor.serialize(result.cursor);
  expect(wire).toBe(JSON.stringify(result.cursor));
  expect(HollanderstoresCursor.fromWire(wire)).toEqual(result.cursor);
  expect(() =>
    HollanderstoresCursor.fromWire(
      wire.replace(/"requests":\d+/, '"requests":0'),
    ),
  ).toThrow();
  const reference = HollanderstoresDurableCursor.checkpoint(result.cursor);
  await expect(
    HollanderstoresDurableCursor.load(reference, async () => result.cursor),
  ).rejects.toThrow("no snapshot path");
  const saved = { ...reference, statePath: "offline/state.json.gz" };
  await expect(
    HollanderstoresDurableCursor.load(saved, async () => ({
      ...result.cursor,
      checksum: "deadbeef",
    })),
  ).rejects.toThrow("checksum changed");
  await expect(
    HollanderstoresDurableCursor.load(
      { ...saved, requests: saved.requests + 1 },
      async () => result.cursor,
    ),
  ).rejects.toThrow("does not match");
  await expect(
    HollanderstoresDurableCursor.load(
      { ...saved, checksum: "deadbeef" },
      async () => result.cursor,
    ),
  ).rejects.toThrow("does not match");
  expect(() =>
    HollanderstoresDurableCursor.parse({
      ...saved,
      pages: result.cursor.pages,
    }),
  ).toThrow();
  expect(() => HollanderstoresDurableCursor.fromWire(" ".repeat(2049))).toThrow(
    "2 KiB",
  );
});

test("the durable reference names every preserved yard within 2 KiB and must match its snapshot", async () => {
  // One saved-shape card per yard keeps the census small.
  const pages = HOLLANDERSTORES_YARDS.map((yard) => ({
    yard: yard.code,
    total: 1,
    rows: [
      {
        displayYear: "'13",
        make: "ACURA",
        model: "RDX",
        stock: "offline",
        vin: "5J8TB4H35DL015046",
        url: `${yard.websiteUrl}VehicleDealerShowParts/${yard.tenant}/1`,
      },
    ],
  }));
  const { checksum, ...initial } = HollanderstoresCursor.initial();
  expect(checksum).toBeString();
  const preserved = HOLLANDERSTORES_YARDS.map((yard) => ({
    code: yard.code,
    reason: "x".repeat(4_000),
  }));
  const state = HollanderstoresCursor.checkpoint({
    ...initial,
    phase: "complete",
    closed: HOLLANDERSTORES_YARDS.length,
    startedAt: Date.now(),
    pages,
    requests: 2 * HOLLANDERSTORES_YARDS.length,
    preserved,
  });
  const reference = {
    ...HollanderstoresDurableCursor.checkpoint(state),
    statePath: "hollanderstores/state",
  };
  const wire = HollanderstoresDurableCursor.serialize(reference);
  expect(Buffer.byteLength(wire)).toBeLessThan(2048);
  const parsed = HollanderstoresDurableCursor.fromWire(wire);
  expect(hollanderstoresPreservedYards(parsed)).toEqual(
    new Set(HOLLANDERSTORES_YARDS.map((yard) => yard.code)),
  );
  expect(
    await HollanderstoresDurableCursor.load(parsed, async () => state),
  ).toEqual(state);
  const { preserved: _dropped, ...withoutPreserved } = reference;
  expect(_dropped).toHaveLength(HOLLANDERSTORES_YARDS.length);
  await expect(
    HollanderstoresDurableCursor.load(withoutPreserved, async () => state),
  ).rejects.toThrow("does not match its durable reference");
  // A yard can only be preserved once it was closed, once and in yard order.
  const closing = {
    ...initial,
    phase: "closing" as const,
    startedAt: Date.now(),
    pages,
  };
  for (const [closed, codes] of [
    [1, ["leblancsauto", "leblancsauto"]],
    [2, ["blvdautoparts", "leblancsauto"]],
    [1, ["blvdautoparts"]],
    [1, ["unknown-yard"]],
  ] as const)
    expect(() =>
      HollanderstoresCursor.checkpoint({
        ...closing,
        closed,
        requests: HOLLANDERSTORES_YARDS.length + closed,
        preserved: codes.map((code) => ({ code, reason: "drift" })),
      }),
    ).toThrow("preserved yard");
});

test("only the winning chunk links to retained cards and terminal state across ordinary cleanup", async () => {
  const initial = HollanderstoresDurableCursor.initial();
  const step = { runId: "fixture", stepId: "first", attempt: 1 };
  const files = new Map<string, Uint8Array>();
  const write = async (_run: string, bytes: Uint8Array) => {
    const digest = createHash("sha256").update(bytes).digest("hex");
    files.set(digest, bytes);
    return digest;
  };
  const next = {
    ...initial,
    phase: "opening" as const,
    requests: 1,
    checksum: "12345678",
    statePath: null,
  };
  const fetched = {
    cursor: next,
    status: "paused" as const,
    pagesProcessed: 1,
    vehiclesProcessed: 0,
    uniqueVehicles: 0,
    duplicateVehicles: 0,
    rejectedVehicles: 0,
    errors: [],
    vehicles: [],
    yards: [],
  };
  const first = await retainHollanderCheckpoint(
    step,
    initial,
    fetched,
    undefined,
    undefined,
    "",
    write,
  );
  const loser = await retainHollanderCheckpoint(
    { ...step, attempt: 2 },
    initial,
    fetched,
    undefined,
    undefined,
    "",
    write,
  );
  if (first.cursor.phase === "initial" || loser.cursor.phase === "initial")
    throw new Error("Missing opening.");
  expect(first.cursor.nativeReceipt).toBeDefined();
  expect(first.cursor.nativeReceipt).not.toBe(loser.cursor.nativeReceipt);
  const carry = await retainHollanderCheckpoint(
    step,
    first.cursor,
    { ...fetched, cursor: { ...next, requests: 2 } },
    undefined,
    undefined,
    "",
    write,
  );
  if (carry.cursor.phase === "initial")
    throw new Error("Missing resumed cursor.");
  expect(carry.cursor.nativeReceipt).toBe(first.cursor.nativeReceipt);
  const complete = {
    ...fetched,
    status: "complete" as const,
    cursor: { ...next, phase: "complete" as const, requests: 3 },
    checkpointState: { phase: "complete", checksum: next.checksum },
  };
  const terminal = await retainHollanderCheckpoint(
    { ...step, stepId: "last" },
    carry.cursor,
    complete,
    undefined,
    {},
    "",
    write,
  );
  if (terminal.cursor.phase !== "complete" || !terminal.cursor.nativeReceipt)
    throw new Error("Missing terminal cursor.");
  const read = (digest: string) => {
    const bytes = files.get(digest);
    if (!bytes) throw new Error("Missing retained digest.");
    return Buffer.from(bytes);
  };
  const link = JSON.parse(read(terminal.cursor.nativeReceipt).toString());
  expect(link.previous).toBe(first.cursor.nativeReceipt);
  expect(JSON.parse(gunzipSync(read(link.terminal)).toString())).toEqual({
    checkpoint: complete.checkpointState,
    knownMakes: {},
    vehicles: [],
    observedVins: [],
    yards: [],
  });
  const failed = await retainHollanderCheckpoint(
    step,
    carry.cursor,
    complete,
    undefined,
    {},
    "",
    async () => {
      throw new Error("storage unavailable");
    },
  );
  expect(failed).toBe(complete);
});

test("hollanderstoresChunkPages uses 8 batches per chunk only during decoding", () => {
  const initial = HollanderstoresDurableCursor.initial();
  expect(hollanderstoresChunkPages(initial, 1)).toBe(1);
  expect(
    hollanderstoresChunkPages(
      {
        source: "hollanderstores",
        version: 2,
        scope: "d4d8553b",
        phase: "opening",
        requests: 5,
        checksum: "00000000",
        statePath: "state.gz",
      },
      1,
    ),
  ).toBe(1);
  expect(
    hollanderstoresChunkPages(
      {
        source: "hollanderstores",
        version: 2,
        scope: "d4d8553b",
        phase: "decoding",
        requests: 428,
        checksum: "00000000",
        statePath: "state.gz",
      },
      1,
    ),
  ).toBe(HOLLANDERSTORES_DECODING_MAX_PAGES);
  expect(
    hollanderstoresChunkPages(
      {
        source: "hollanderstores",
        version: 2,
        scope: "d4d8553b",
        phase: "closing",
        requests: 500,
        checksum: "00000000",
        statePath: "state.gz",
      },
      1,
    ),
  ).toBe(1);
});

test("durable checkpoints preserve opening-failed yards across opening, load validation, and yardChecks", async () => {
  const store = IngestionSnapshotStore.memory();
  const load = async (path: string) => (await store.load(path)).checkpointState;
  const failedYard = HOLLANDERSTORES_YARDS[0];
  const result = await Effect.runPromise(
    streamHollanderstoresDurableInventory(
      {
        startCursor: HollanderstoresDurableCursor.initial(),
        loadState: load,
        maxPages: 2,
        onBatch: () => Effect.die("Partial census must not publish"),
        readPage: (yard) =>
          yard.code === failedYard.code
            ? Effect.fail(
                new HollanderstoresProviderError({
                  operation: yard.websiteUrl + "VehicleDealerSearch",
                  cause: "Expected complete HTTP 200 text/html; received 500",
                }),
              )
            : Effect.succeed(hollanderstoresFixture(yard.code)),
      },
      (options) =>
        streamHollanderstoresInventory({
          ...options,
          decodeBatch: () => Effect.die("Opening census must not decode"),
        }),
    ),
  );
  expect(result.status).toBe("paused");
  expect(result.pagesProcessed).toBe(2);
  expect(result.cursor.phase).toBe("opening");
  expect(result.cursor.preserved).toEqual([failedYard.code]);

  const statePath = await store.put({
    runId: "hollander-opening-preserved",
    source: "hollanderstores",
    chunk: {
      vehicles: [],
      observedVins: [],
      checkpointState: result.checkpointState,
    },
  });
  const saved = { ...result.cursor, statePath };
  const wire = HollanderstoresDurableCursor.serialize(saved);
  expect(Buffer.byteLength(wire)).toBeLessThan(2048);
  const loaded = await HollanderstoresDurableCursor.load(
    HollanderstoresDurableCursor.fromWire(wire),
    load,
  );
  expect(loaded).toEqual(result.checkpointState);
  expect(loaded.pages.map((p) => p.yard)).toEqual([
    HOLLANDERSTORES_YARDS[1].code,
  ]);
  expect(loaded.preserved?.[0]?.code).toBe(failedYard.code);
  expect(loaded.preserved?.[0]?.reason).toContain("opening read failed");

  // Terminal durable cursor reports the opening-failed yard as "preserved" and
  // every healthy yard as "fetched".
  const { checksum, ...initial } = HollanderstoresCursor.initial();
  expect(checksum).toBeString();
  const completeState = HollanderstoresCursor.checkpoint({
    ...initial,
    phase: "complete",
    closed: HOLLANDERSTORES_YARDS.length,
    startedAt: Date.now(),
    pages: HOLLANDERSTORES_YARDS.slice(1).map((yard) => ({
      yard: yard.code,
      total: 1,
      rows: [
        {
          displayYear: "'13",
          make: "ACURA",
          model: "RDX",
          stock: "offline",
          vin: "5J8TB4H35DL015046",
          url: `${yard.websiteUrl}VehicleDealerShowParts/${yard.tenant}/1`,
        },
      ],
    })),
    requests: 2 * HOLLANDERSTORES_YARDS.length - 1,
    preserved: [
      {
        code: failedYard.code,
        reason: `${failedYard.code} opening read failed: HTTP 500`,
      },
    ],
  });
  const completeRef = {
    ...HollanderstoresDurableCursor.checkpoint(completeState),
    statePath: "hollanderstores/complete",
  };
  expect(hollanderstoresPreservedYards(completeRef)).toEqual(
    new Set([failedYard.code]),
  );
  const checks = hollanderstoresYardChecks(completeRef);
  expect(checks.find((c) => c.locationCode === failedYard.code)?.outcome).toBe(
    "preserved",
  );
  expect(
    checks
      .filter((c) => c.locationCode !== failedYard.code)
      .every((c) => c.outcome === "fetched"),
  ).toBe(true);

  // Opening checkpoints reject invalid preserved yards (out of range or overlapping with pages).
  expect(() =>
    HollanderstoresCursor.checkpoint({
      ...initial,
      phase: "opening",
      startedAt: Date.now(),
      pages: loaded.pages,
      requests: 2,
      preserved: [
        {
          code: HOLLANDERSTORES_YARDS[1].code,
          reason: "overlaps with pages",
        },
      ],
    }),
  ).toThrow("preserved yard");
});
