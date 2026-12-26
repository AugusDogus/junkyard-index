import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { retainHollanderCheckpoint } from "./hollanderstores-native-checkpoint";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/libsql";
import { Effect } from "effect";
import {
  dehydrateStepReturnValue,
  dehydrateWorkflowReturnValue,
} from "@workflow/core/serialization";
import { createDurableIngestionRepository } from "./durable-ingestion-repository";
import {
  createTestClient,
  TEST_SCHEMA,
} from "./durable-ingestion-test-fixtures";
import {
  HollanderstoresDurableCursor,
  hollanderstoresPreservedYards,
} from "./hollanderstores-durable-cursor";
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
import { connectorChunkMetrics } from "./connector-chunk";

test("Hollander checkpoints keep workflow inputs and results small and resume the atomically saved blob", async () => {
  const database = createTestClient();
  try {
    await database.client.executeMultiple(TEST_SCHEMA);
    const store = IngestionSnapshotStore.memory();
    const repository = createDurableIngestionRepository(
      drizzle(database.client),
      database.client,
      store,
    );
    const runId = "hollander-snapshot";
    await repository.initialize(runId);
    const initial = HollanderstoresDurableCursor.initial();
    const result = await Effect.runPromise(
      streamHollanderstoresDurableInventory(
        {
          startCursor: initial,
          loadState: async (path) => (await store.load(path)).checkpointState,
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
    const fetched = {
      ...result,
      ...connectorChunkMetrics(result, 0),
      vehicles: [],
      yards: [],
    };
    const saved = await repository.checkpointChunk({
      runId,
      requestedCursor: initial,
      fetched,
    });
    if (saved.cursor.phase === "initial" || !saved.cursor.statePath)
      throw new Error("Missing saved reference");
    expect(saved.status).toBe("paused");
    expect(saved.count).toBe(0);
    expect(saved.cursor.requests).toBe(1);
    const state = await HollanderstoresDurableCursor.load(
      saved.cursor,
      async (path) => (await store.load(path)).checkpointState,
    );
    expect(state.pages).toHaveLength(1);
    expect(state).toEqual(result.checkpointState);
    expect(
      await repository.getCheckpoint({ runId, requestedCursor: initial }),
    ).toEqual(saved);
    expect(
      await repository.checkpointChunk({
        runId,
        requestedCursor: initial,
        fetched,
      }),
    ).toEqual(saved);
    expect(store.pathnames()).toHaveLength(1);
    expect(Buffer.byteLength(JSON.stringify(saved))).toBeLessThan(2048);
    // These are the actual Workflow 5.4 step-result and step-input codecs.
    for (const payload of [
      await dehydrateStepReturnValue(saved, runId, undefined),
      await dehydrateWorkflowReturnValue(
        [runId, saved.cursor],
        runId,
        undefined,
      ),
    ]) {
      expect(payload).toBeInstanceOf(Uint8Array);
      if (!(payload instanceof Uint8Array))
        throw new Error("Expected binary workflow payload");
      expect(payload.byteLength).toBeLessThan(2048);
    }
    const row = await database.client.execute(
      "select next_cursor, snapshot_chunks from ingestion_source_run where source = 'hollanderstores'",
    );
    expect(Buffer.byteLength(String(row.rows[0]?.next_cursor))).toBeLessThan(
      2048,
    );
    expect(String(row.rows[0]?.snapshot_chunks)).toContain(
      saved.cursor.statePath,
    );
    await store.delete(store.pathnames(), { kind: "best-effort" });
    await expect(
      HollanderstoresDurableCursor.load(
        saved.cursor,
        async (path) => (await store.load(path)).checkpointState,
      ),
    ).rejects.toThrow("missing");
  } finally {
    database.cleanup();
  }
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
        scope: "f9f17bfc",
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
        scope: "f9f17bfc",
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
        scope: "f9f17bfc",
        phase: "closing",
        requests: 500,
        checksum: "00000000",
        statePath: "state.gz",
      },
      1,
    ),
  ).toBe(1);
});
