import { describe, expect, it } from "bun:test";
import { RuntimeContext } from "alchemy";
import { Effect } from "effect";
import {
  diagnosticsLatestKey,
  diagnosticsRunKey,
  handoffKey,
  isR2CheckpointStatePath,
  kernelUsageMonth,
  mergeKernelUsageEntries,
  parseDiagnosticsPath,
  parseHandoffPath,
  readCheckpointState,
  readHandoffSnapshot,
  readKernelUsageEntries,
  readProgressCheckpoint,
  readRunDiagnostics,
  readTerminalCursor,
  storeCheckpointState,
  storeHandoffSnapshot,
  storeProgressCheckpoint,
  storeRunDiagnostics,
  storeTerminalCursor,
  terminalCursorKey,
  type HandoffBucket,
  type HandoffSnapshot,
  type ProgressCheckpoint,
} from "./handoff-store.ts";
import type { RunDiagnostics } from "./run-diagnostics.ts";

function fakeBucket(): HandoffBucket {
  const objects = new Map<string, string>();

  return {
    put: (key, value) => {
      objects.set(key, value);

      return Effect.succeed(null);
    },
    get: (key) => {
      const value = objects.get(key);

      if (value === undefined) return Effect.succeed(null);

      return Effect.succeed({ text: () => Effect.succeed(value) });
    },
  };
}

describe("handoff-store", () => {
  it("parses valid /handoff/:day/:source paths and rejects malformed ones", () => {
    expect(parseHandoffPath("/handoff/2026-12-13/wrenchapart")).toEqual({
      day: "2026-12-13",
      source: "wrenchapart",
    });
    expect(parseHandoffPath("/handoff/2026-12-13/unknownsource")).toBeNull();
    expect(parseHandoffPath("/handoff/not-a-day/wrenchapart")).toBeNull();
    expect(parseHandoffPath("/status")).toBeNull();
  });

  it("stores and reads back a normalized handoff snapshot by day and source", async () => {
    const client = fakeBucket();

    const snapshot: HandoffSnapshot = {
      version: 1,
      source: "wrenchapart",
      day: "2026-12-13",
      runId: "cf-wrenchapart-2026-12-13-1",
      publishedAt: 1797138000000,
      terminalCursor: { source: "wrenchapart", done: true },
      pagesProcessed: 1,
      vehiclesProcessed: 1,
      uniqueVehicles: 1,
      duplicateVehicles: 0,
      rejectedVehicles: 0,
      errors: [],
      vehicles: [],
      yards: [],
      observedVins: ["1HGCM82633A004352"],
    };

    const digest = await Effect.runPromise(storeHandoffSnapshot(client, snapshot));
    expect(digest).toMatch(/^[a-f0-9]{64}$/u);
    expect(handoffKey("2026-12-13", "wrenchapart")).toBe("v1/2026-12-13/wrenchapart.json");

    const raw = await Effect.runPromise(readHandoffSnapshot(client, "2026-12-13", "wrenchapart"));

    if (raw === null) throw new Error("Expected stored handoff snapshot");

    expect(JSON.parse(raw)).toEqual(snapshot);

    const missing = await Effect.runPromise(readHandoffSnapshot(client, "2026-12-13", "row52"));
    expect(missing).toBeNull();
  });

  it("round-trips valid progress checkpoints in place and rejects malformed payloads", async () => {
    const client = fakeBucket();

    const checkpoint: ProgressCheckpoint = {
      version: 1,
      source: "pyp",
      day: "2026-12-16",
      cursor: { source: "pyp", storeIndex: 2 },
      pagesProcessed: 12,
      raw: 1,
      processed: 1,
      rejected: 0,
      reportedDuplicates: 0,
      yards: [],
      vehicles: [
        {
          source: "pyp",
          vin: "1HGCM82633A004352",
          year: 2012,
          make: "Honda",
          model: "Civic",
          color: "Blue",
          stockNumber: "S1",
          imageUrl: null,
          availableDate: "2026-12-16",
          locationCode: "1001",
          locationName: "LKQ Pick Your Part",
          locationCity: "Austin",
          state: "Texas",
          stateAbbr: "TX",
          lat: 30.26,
          lng: -97.74,
          section: null,
          row: "12",
          space: null,
          detailsUrl: null,
          partsUrl: null,
          pricesUrl: null,
          engine: null,
          trim: null,
          transmission: null,
        },
      ],
      observed: [{ vin: "1HGCM82633A004352", locationCode: "1001" }],
    };

    await Effect.runPromise(storeProgressCheckpoint(client, checkpoint));

    const loaded = await Effect.runPromise(readProgressCheckpoint(client, "2026-12-16", "pyp"));
    expect(loaded).toEqual(checkpoint);

    await Effect.runPromise(
      client
        .put("progress/v2/2026-12-16/row52.json", "{not-json")
        .pipe(Effect.provide(RuntimeContext.phantom)),
    );
    expect(
      await Effect.runPromise(readProgressCheckpoint(client, "2026-12-16", "row52")),
    ).toBeNull();

    await Effect.runPromise(
      client
        .put("progress/v2/2026-12-16/row52.json", JSON.stringify({ version: 2 }))
        .pipe(Effect.provide(RuntimeContext.phantom)),
    );
    expect(
      await Effect.runPromise(readProgressCheckpoint(client, "2026-12-16", "row52")),
    ).toBeNull();
  });

  it("shards large progress checkpoints into bounded R2 vehicle parts and reassembles them", async () => {
    const client = fakeBucket();

    const baseVehicle = {
      source: "pyp" as const,
      year: 2012,
      make: "Honda",
      model: "Civic",
      color: "Blue",
      stockNumber: "S1",
      imageUrl: null,
      availableDate: "2026-12-16",
      locationCode: "1001",
      locationName: "LKQ Pick Your Part",
      locationCity: "Austin",
      state: "Texas",
      stateAbbr: "TX",
      lat: 30.26,
      lng: -97.74,
      section: null,
      row: "12",
      space: null,
      detailsUrl: null,
      partsUrl: null,
      pricesUrl: null,
      engine: null,
      trim: null,
      transmission: null,
    };

    const vehicles = [
      { ...baseVehicle, vin: "1HGCM82633A000001" },
      { ...baseVehicle, vin: "1HGCM82633A000002" },
      { ...baseVehicle, vin: "1HGCM82633A000003" },
      { ...baseVehicle, vin: "1HGCM82633A000004" },
      { ...baseVehicle, vin: "1HGCM82633A000005" },
    ];

    const checkpoint: ProgressCheckpoint = {
      version: 1,
      source: "pyp",
      day: "2026-12-16",
      cursor: { source: "pyp", storeIndex: 2 },
      pagesProcessed: 12,
      raw: 5,
      processed: 5,
      rejected: 0,
      reportedDuplicates: 0,
      yards: [],
      vehicles,
      observed: [],
    };

    await Effect.runPromise(storeProgressCheckpoint(client, checkpoint, 2));

    const loaded = await Effect.runPromise(readProgressCheckpoint(client, "2026-12-16", "pyp"));
    expect(loaded?.vehicles).toEqual(vehicles);
    expect(loaded?.vehicleParts).toBe(3);

    // A missing shard fails closed so a partial checkpoint is never resumed.
    await Effect.runPromise(
      client
        .put("progress/v2/2026-12-16/pyp.part-1.json", "")
        .pipe(Effect.provide(RuntimeContext.phantom)),
    );
    expect(await Effect.runPromise(readProgressCheckpoint(client, "2026-12-16", "pyp"))).toBeNull();
  });

  it("strips excess yard properties when reading legacy checkpoints", async () => {
    const client = fakeBucket();

    await Effect.runPromise(
      client
        .put(
          "progress/v2/2026-12-16/pullsavewa.json",
          JSON.stringify({
            version: 1,
            source: "pullsavewa",
            day: "2026-12-16",
            cursor: null,
            pagesProcessed: 1,
            raw: 0,
            processed: 0,
            rejected: 0,
            reportedDuplicates: 0,
            yards: [
              {
                source: "pullsavewa",
                code: "mead",
                name: "Pull & Save - Mead",
                operator: null,
                address: null,
                city: "Mead",
                state: "WA",
                postalCode: null,
                lat: null,
                lng: null,
                websiteUrl: null,
                phone: null,
                email: null,
                inventoryUrl: "https://pullandsave.com/mead-inventory/",
              },
            ],
            vehicles: [],
            observed: [],
          }),
        )
        .pipe(Effect.provide(RuntimeContext.phantom)),
    );

    const loaded = await Effect.runPromise(
      readProgressCheckpoint(client, "2026-12-16", "pullsavewa"),
    );

    const yard = loaded?.yards[0];

    if (!yard) throw new Error("Expected decoded yard");

    expect(Object.hasOwn(yard, "inventoryUrl")).toBe(false);
  });

  it("stores and reads back lightweight terminal cursors by source", async () => {
    const client = fakeBucket();

    const record = {
      version: 1 as const,
      source: "six03" as const,
      day: "2026-12-18" as const,
      runId: "cf-six03-2026-12-18-1",
      publishedAt: 1797610000000,
      terminalCursor: { source: "six03", version: 1, phase: "complete" },
    };

    const stored = await Effect.runPromise(storeTerminalCursor(client, record));
    expect(stored).toBe(true);
    expect(terminalCursorKey("six03")).toBe("terminal-cursor/v1/six03.json");

    const loaded = await Effect.runPromise(readTerminalCursor(client, "six03"));
    expect(loaded).toEqual(record);

    expect(await Effect.runPromise(readTerminalCursor(client, "citymotors"))).toBeNull();
  });

  it("parses valid /diagnostics/:day/:source[/:runId] paths and rejects malformed ones", () => {
    expect(parseDiagnosticsPath("/diagnostics/2026-12-24/urgiis")).toEqual({
      day: "2026-12-24",
      source: "urgiis",
    });
    expect(parseDiagnosticsPath("/diagnostics/2026-12-24/urgiis/cf-urgiis-2026-12-24-1")).toEqual({
      day: "2026-12-24",
      source: "urgiis",
      runId: "cf-urgiis-2026-12-24-1",
    });
    expect(parseDiagnosticsPath("/diagnostics/2026-12-24/unknownsource")).toBeNull();
    expect(parseDiagnosticsPath("/diagnostics/2026-12-24/urgiis/bad/path")).toBeNull();
  });

  it("stores and reads back run diagnostics under both per-run and latest keys", async () => {
    const client = fakeBucket();

    const record: RunDiagnostics = {
      version: 1,
      source: "urgiis",
      day: "2026-12-24",
      runId: "cf-urgiis-2026-12-24-1798132477000",
      recordedAt: 1798132477000,
      outcome: "rejected",
      error: "SourceCensusConflict: URG yard higgins is below half its previous count.",
      acceptedYards: ["higgins"],
      preservedYards: ["norbs", "stroud"],
      yardIssues: [
        { code: "norbs", disposition: "blocked", reason: "HTTP 403 on model page" },
        { code: "stroud", disposition: "blocked", reason: "Badge drift exceeded limit" },
      ],
      warnings: ["Norbs blocked after 3 attempts"],
      errors: [],
    };

    expect(diagnosticsLatestKey("2026-12-24", "urgiis")).toBe(
      "diagnostics/v1/2026-12-24/urgiis.json",
    );
    expect(diagnosticsRunKey("2026-12-24", "urgiis", "cf-urgiis-2026-12-24-1798132477000")).toBe(
      "diagnostics/v1/2026-12-24/urgiis/cf-urgiis-2026-12-24-1798132477000.json",
    );

    await Effect.runPromise(storeRunDiagnostics(client, record));

    const latest = await Effect.runPromise(readRunDiagnostics(client, "2026-12-24", "urgiis"));

    if (latest === null) throw new Error("Expected latest diagnostics");

    expect(JSON.parse(latest)).toEqual(record);

    const byRun = await Effect.runPromise(
      readRunDiagnostics(client, "2026-12-24", "urgiis", record.runId),
    );

    if (byRun === null) throw new Error("Expected per-run diagnostics");

    expect(JSON.parse(byRun)).toEqual(record);

    expect(await Effect.runPromise(readRunDiagnostics(client, "2026-12-24", "row52"))).toBeNull();
  });

  it("round-trips progress checkpoints carrying bounded diagnostics", async () => {
    const client = fakeBucket();

    const checkpoint: ProgressCheckpoint = {
      version: 1,
      source: "urgiis",
      day: "2026-12-24",
      cursor: null,
      pagesProcessed: 0,
      raw: 0,
      processed: 0,
      rejected: 0,
      reportedDuplicates: 0,
      yards: [],
      vehicles: [],
      observed: [],
      diagnostics: {
        acceptedYards: ["higgins"],
        preservedYards: ["norbs", "stroud"],
        yardIssues: [{ code: "norbs", disposition: "blocked", reason: "HTTP 403 on model page" }],
        warnings: ["Norbs blocked"],
        errors: [],
      },
    };

    await Effect.runPromise(storeProgressCheckpoint(client, checkpoint));
    const loaded = await Effect.runPromise(readProgressCheckpoint(client, "2026-12-24", "urgiis"));
    expect(loaded).toEqual(checkpoint);
  });

  it("round-trips progress checkpoints carrying crawlStartedAt", async () => {
    const client = fakeBucket();

    const checkpoint: ProgressCheckpoint = {
      version: 1,
      source: "central",
      day: "2026-12-24",
      crawlStartedAt: Date.parse("2026-12-24T22:00:00Z"),
      cursor: { source: "central", phase: "models", day: 20811 },
      pagesProcessed: 12,
      raw: 0,
      processed: 0,
      rejected: 0,
      reportedDuplicates: 0,
      yards: [],
      vehicles: [],
      observed: [],
    };

    await Effect.runPromise(storeProgressCheckpoint(client, checkpoint));
    const loaded = await Effect.runPromise(readProgressCheckpoint(client, "2026-12-24", "central"));
    expect(loaded).toEqual(checkpoint);
  });

  it("round-trips R2 checkpointState payloads and validates R2 statePath format", async () => {
    const client = fakeBucket();
    const path = "checkpoint-state/v1/urgiis/cf-urgiis-2026-12-26-1/a1b2c3d4-1234.json.gz";

    expect(isR2CheckpointStatePath(path)).toBe(true);
    expect(
      isR2CheckpointStatePath("ingestion-runs/run-1/urgiis/checkpoint-state/state.json.gz"),
    ).toBe(false);

    await Effect.runPromise(storeCheckpointState(client, path, "gzip:H4sIAAAAAAAA"));
    expect(await Effect.runPromise(readCheckpointState(client, path))).toBe("gzip:H4sIAAAAAAAA");
    expect(
      await Effect.runPromise(
        readCheckpointState(client, "checkpoint-state/v1/urgiis/missing/0.json.gz"),
      ),
    ).toBeNull();
  });

  it("merges and reads per-month Kernel usage ledger entries in R2", async () => {
    const client = fakeBucket();
    const month = kernelUsageMonth(Date.parse("2026-12-26T15:00:00Z"));
    expect(month).toBe("2026-12");

    expect(await Effect.runPromise(readKernelUsageEntries(client, "urgiis", month))).toEqual([]);

    await Effect.runPromise(
      mergeKernelUsageEntries(client, "urgiis", month, [
        {
          id: "u1",
          source: "urgiis",
          mode: "headless",
          startedAt: 1000,
          endedAt: 2000,
        },
      ]),
    );

    await Effect.runPromise(
      mergeKernelUsageEntries(client, "urgiis", month, [
        {
          id: "u1",
          source: "urgiis",
          mode: "headless",
          startedAt: 1000,
          endedAt: 2500,
        },
        {
          id: "u2",
          source: "urgiis",
          mode: "headless",
          startedAt: 3000,
          endedAt: 4000,
        },
      ]),
    );

    expect(await Effect.runPromise(readKernelUsageEntries(client, "urgiis", month))).toEqual([
      {
        id: "u1",
        source: "urgiis",
        mode: "headless",
        startedAt: 1000,
        endedAt: 2500,
      },
      {
        id: "u2",
        source: "urgiis",
        mode: "headless",
        startedAt: 3000,
        endedAt: 4000,
      },
    ]);
  });
});
