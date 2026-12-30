import { describe, expect, it } from "bun:test";
import { gunzipSync, gzipSync } from "node:zlib";
import { RuntimeContext } from "alchemy";
import { IngestionSource } from "@junkyard-index/inventory/source";
import { Effect, Option, Schema } from "effect";
import { CensusIdentity, CensusVehicle, CensusYard } from "../publication/contracts.ts";
import { IngestionDay } from "./contracts.ts";
import {
  AUTORECYCLER_ORG_GEO_KEY,
  clearProgressCheckpoint,
  diagnosticsLatestKey,
  diagnosticsRunKey,
  handoffKey,
  isR2CheckpointStatePath,
  isR2EphemeralCheckpointStatePath,
  isR2TerminalCheckpointStatePath,
  kernelUsageKey,
  kernelUsageMonth,
  mergeAutorecyclerOrgGeos,
  mergeKernelUsageEntries,
  mergeWeberbrothersDetailCache,
  parseDiagnosticsPath,
  parseHandoffPath,
  progressStreamedPartKey,
  R2_EPHEMERAL_CHECKPOINT_STATE_PREFIX,
  R2_TERMINAL_CHECKPOINT_STATE_PREFIX,
  readAutorecyclerOrgGeos,
  readCheckpointState,
  readHandoffSnapshot,
  readKernelUsageEntries,
  readProgressCheckpoint,
  readRunDiagnostics,
  readStreamedVehiclePart,
  readTerminalCursor,
  readUrgiisCensusSeeds,
  readWeberbrothersDetailCache,
  storeCheckpointState,
  storeHandoffSnapshot,
  storeProgressCheckpoint,
  storeRunDiagnostics,
  storeStreamedVehiclePart,
  storeTerminalCursor,
  terminalCursorKey,
  URGIIS_CENSUS_SEEDS_PREFIX,
  WEBERBROTHERS_DETAIL_CACHE_KEY,
  type HandoffBucket,
  type HandoffSnapshot,
  type ProgressCheckpoint,
  type ProgressCheckpointV2,
} from "./handoff-store.ts";
import { CheckpointDiagnostics, type RunDiagnostics } from "./run-diagnostics.ts";
import { HANDOFF_SNAPSHOTS_LIFECYCLE_RULES } from "../ingestion-worker.ts";

function toText(value: string | Uint8Array): string {
  return value instanceof Uint8Array ? new TextDecoder().decode(value) : value;
}

function fakeBucket(): HandoffBucket {
  const objects = new Map<string, string>();

  return {
    put: (key, value) => {
      objects.set(key, toText(value));

      return Effect.succeed(null);
    },
    get: (key) => {
      const value = objects.get(key);

      if (value === undefined) return Effect.succeed(null);

      return Effect.succeed({ text: () => Effect.succeed(value) });
    },
  };
}

function makeEtagBucket(options?: {
  readonly injectConflictOnce?: {
    readonly key: string;
    readonly value: Uint8Array;
  };
}) {
  const objects = new Map<string, { bytes: Uint8Array; etag: string }>();
  let version = 0;
  let conflictInjected = false;
  let putCalls = 0;
  let preconditionFailures = 0;

  const setRaw = (key: string, value: string | Uint8Array) => {
    version += 1;

    const bytes =
      value instanceof Uint8Array ? new Uint8Array(value) : new TextEncoder().encode(value);

    const etag = `etag-${version}`;
    objects.set(key, { bytes, etag });

    return etag;
  };

  const bucket: HandoffBucket = {
    put: (key, value, putOptions) =>
      Effect.sync(() => {
        putCalls += 1;

        if (
          !conflictInjected &&
          options?.injectConflictOnce !== undefined &&
          options.injectConflictOnce.key === key
        ) {
          conflictInjected = true;
          setRaw(key, options.injectConflictOnce.value);
        }

        const current = objects.get(key);
        const onlyIf = putOptions?.onlyIf;

        if (onlyIf?.etagDoesNotMatch === "*" && current !== undefined) {
          preconditionFailures += 1;

          return null;
        }

        if (
          onlyIf?.etagMatches !== undefined &&
          (current === undefined || current.etag !== onlyIf.etagMatches)
        ) {
          preconditionFailures += 1;

          return null;
        }

        const etag = setRaw(key, value);

        return { key, etag };
      }),
    get: (key) =>
      Effect.sync(() => {
        const entry = objects.get(key);

        if (!entry) return null;

        return {
          etag: entry.etag,
          text: () => Effect.succeed(new TextDecoder().decode(entry.bytes)),
          arrayBuffer: () => Effect.succeed(new Uint8Array(entry.bytes).buffer),
        };
      }),
    list: (listOptions) =>
      Effect.sync(() => {
        const prefix = listOptions?.prefix ?? "";
        const matched: { readonly key: string }[] = [];

        for (const key of objects.keys()) {
          if (key.startsWith(prefix)) matched.push({ key });
        }

        return { objects: matched, truncated: false };
      }),
  };

  return {
    bucket,
    objects,
    setRaw,
    stats: () => ({ putCalls, preconditionFailures }),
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
    expect(loaded).toEqual({ status: "found", checkpoint });

    await Effect.runPromise(
      client
        .put("progress/v2/2026-12-16/row52.json", "{not-json")
        .pipe(Effect.provide(RuntimeContext.phantom)),
    );
    expect(
      await Effect.runPromise(readProgressCheckpoint(client, "2026-12-16", "row52")),
    ).toMatchObject({ status: "corrupt" });

    await Effect.runPromise(
      client
        .put("progress/v2/2026-12-16/row52.json", JSON.stringify({ version: 2 }))
        .pipe(Effect.provide(RuntimeContext.phantom)),
    );
    expect(
      await Effect.runPromise(readProgressCheckpoint(client, "2026-12-16", "row52")),
    ).toMatchObject({ status: "corrupt" });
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
    expect(loaded.status).toBe("found");

    if (loaded.status !== "found") throw new Error("Expected found checkpoint");

    expect(loaded.checkpoint.vehicles).toEqual(vehicles);
    expect(loaded.checkpoint.version === 1 ? loaded.checkpoint.vehicleParts : undefined).toBe(3);

    // A missing/empty shard fails closed as corrupt so a partial checkpoint is never resumed.
    await Effect.runPromise(
      client
        .put("progress/v2/2026-12-16/pyp.part-1.json", "")
        .pipe(Effect.provide(RuntimeContext.phantom)),
    );
    expect(
      await Effect.runPromise(readProgressCheckpoint(client, "2026-12-16", "pyp")),
    ).toMatchObject({ status: "corrupt" });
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

    const yard = loaded.status === "found" ? loaded.checkpoint.yards[0] : undefined;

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
    expect(loaded).toEqual({ status: "found", record });

    expect(await Effect.runPromise(readTerminalCursor(client, "citymotors"))).toEqual({
      status: "missing",
    });
  });

  it("readTerminalCursor distinguishes found, missing, corrupt, and read_error results without returning null on R2 failures", async () => {
    const objects = new Map<string, string>();
    let failNextGet: Error | null = null;
    let failNextText: Error | null = null;

    const bucket: HandoffBucket = {
      put: (key, value) => {
        objects.set(key, toText(value));

        return Effect.succeed(null);
      },
      get: (key) =>
        Effect.suspend(() => {
          if (failNextGet !== null) {
            const err = failNextGet;
            failNextGet = null;

            return Effect.fail(err);
          }

          const value = objects.get(key);

          if (value === undefined) return Effect.succeed(null);

          return Effect.succeed({
            text: () =>
              Effect.suspend(() => {
                if (failNextText !== null) {
                  const err = failNextText;
                  failNextText = null;

                  return Effect.fail(err);
                }

                return Effect.succeed(value);
              }),
          });
        }),
    };

    const key = terminalCursorKey("urgiis");

    expect(await Effect.runPromise(readTerminalCursor(bucket, "urgiis"))).toEqual({
      status: "missing",
    });

    failNextGet = new Error("R2 GET 503 Service Unavailable");
    expect(await Effect.runPromise(readTerminalCursor(bucket, "urgiis"))).toMatchObject({
      status: "read_error",
      message: expect.stringContaining("R2 GET 503 Service Unavailable"),
    });

    const record = {
      version: 1 as const,
      source: "urgiis" as const,
      day: "2026-12-27" as const,
      runId: "cf-urgiis-2026-12-27-1",
      publishedAt: 1798345842435,
      terminalCursor: { source: "urgiis", phase: "complete" },
      checkpointStatePath:
        "terminal-checkpoint-state/v1/urgiis/cf-urgiis-2026-12-27-1/00000000-0001.json.gz",
    };

    await Effect.runPromise(storeTerminalCursor(bucket, record));
    expect(await Effect.runPromise(readTerminalCursor(bucket, "urgiis"))).toEqual({
      status: "found",
      record,
    });

    failNextText = new Error("R2 terminal cursor stream reset");
    expect(await Effect.runPromise(readTerminalCursor(bucket, "urgiis"))).toMatchObject({
      status: "read_error",
      message: expect.stringContaining("R2 terminal cursor stream reset"),
    });

    objects.set(key, "");
    expect(await Effect.runPromise(readTerminalCursor(bucket, "urgiis"))).toMatchObject({
      status: "corrupt",
    });

    objects.set(key, "{not-valid-json");
    expect(await Effect.runPromise(readTerminalCursor(bucket, "urgiis"))).toMatchObject({
      status: "corrupt",
    });

    objects.set(key, JSON.stringify({ ...record, source: "citymotors" }));
    expect(await Effect.runPromise(readTerminalCursor(bucket, "urgiis"))).toMatchObject({
      status: "corrupt",
    });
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
    expect(loaded).toEqual({ status: "found", checkpoint });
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
    expect(loaded).toEqual({ status: "found", checkpoint });
  });

  it("stores and reads v2 streamed manifests lazily without reading R2 part objects on resume, and cleans up parts cleanly", async () => {
    const objects = new Map<string, string>();
    let partGets = 0;

    const bucket: HandoffBucket = {
      put: (key, value) => {
        objects.set(key, toText(value));

        return Effect.succeed(null);
      },
      get: (key) => {
        if (key.includes("/parts/")) partGets += 1;
        const value = objects.get(key);

        if (value === undefined) return Effect.succeed(null);

        return Effect.succeed({ text: () => Effect.succeed(value) });
      },
      delete: (keys) => {
        for (const key of Array.isArray(keys) ? keys : [keys]) objects.delete(key);

        return Effect.void;
      },
      list: (options) => {
        const prefix = options?.prefix ?? "";
        const matched: { readonly key: string }[] = [];

        for (const key of objects.keys()) {
          if (key.startsWith(prefix)) matched.push({ key });
        }

        return Effect.succeed({ objects: matched, truncated: false });
      },
    };

    const sha0 = "a".repeat(64);
    const sha1 = "b".repeat(64);

    const adoptedKey = progressStreamedPartKey({
      day: "2026-12-25",
      source: "pyp",
      runId: "cf-pyp-2026-12-25-1",
      ordinal: 0,
      sha256: sha0,
    });

    const todayKey = progressStreamedPartKey({
      day: "2026-12-26",
      source: "pyp",
      runId: "cf-pyp-2026-12-26-2",
      ordinal: 1,
      sha256: sha1,
    });

    const orphanKey = progressStreamedPartKey({
      day: "2026-12-26",
      source: "pyp",
      runId: "cf-pyp-2026-12-26-crashed",
      ordinal: 1,
      sha256: "c".repeat(64),
    });

    const obsoleteKey = progressStreamedPartKey({
      day: "2026-12-25",
      source: "pyp",
      runId: "cf-pyp-2026-12-25-restarted",
      ordinal: 0,
      sha256: "d".repeat(64),
    });

    expect(adoptedKey).toBe(
      `progress/v2/2026-12-25/pyp/parts/cf-pyp-2026-12-25-1-0-${sha0.slice(0, 16)}.json`,
    );

    const vehicle: CensusVehicle = {
      source: "pyp",
      vin: "1HGCM82633A004352",
      year: 2012,
      make: "Honda",
      model: "Civic",
      color: "Blue",
      stockNumber: "S1",
      imageUrl: null,
      availableDate: "2026-12-26",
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

    await Effect.runPromise(storeStreamedVehiclePart(bucket, adoptedKey, [vehicle]));
    await Effect.runPromise(storeStreamedVehiclePart(bucket, todayKey, [vehicle]));
    await Effect.runPromise(storeStreamedVehiclePart(bucket, orphanKey, [vehicle]));
    await Effect.runPromise(storeStreamedVehiclePart(bucket, obsoleteKey, [vehicle]));

    const manifest: ProgressCheckpointV2 = {
      version: 2,
      source: "pyp",
      day: "2026-12-26",
      crawlStartedAt: Date.parse("2026-12-25T23:00:00Z"),
      cursor: { source: "pyp", storeIndex: 2 },
      pagesProcessed: 10,
      raw: 2,
      processed: 2,
      rejected: 0,
      reportedDuplicates: 0,
      yards: [],
      vehicles: [],
      observed: [],
      streamedParts: [
        { key: adoptedKey, ordinal: 0, vehicleCount: 1, sha256: sha0 },
        { key: todayKey, ordinal: 1, vehicleCount: 1, sha256: sha1 },
      ],
      vinYards: [{ locationCode: "1001", vins: [vehicle.vin] }],
    };

    await Effect.runPromise(storeProgressCheckpoint(bucket, manifest));

    // Resume reads ONLY the manifest (0 R2 part GETs).
    const loaded = await Effect.runPromise(readProgressCheckpoint(bucket, "2026-12-26", "pyp"));
    expect(loaded).toEqual({ status: "found", checkpoint: manifest });
    expect(partGets).toBe(0);

    // Individual part read works lazily when staging.
    const partVehicles = await Effect.runPromise(readStreamedVehiclePart(bucket, adoptedKey));
    expect(partVehicles).toEqual({ status: "found", vehicles: [vehicle] });
    expect(partGets).toBe(1);

    // keepParts: true (cross-midnight adoption) clears only the manifest, preserving parts.
    await Effect.runPromise(
      clearProgressCheckpoint(bucket, "2026-12-26", "pyp", { keepParts: true }),
    );
    expect(objects.has("progress/v2/2026-12-26/pyp.json")).toBe(false);
    expect(objects.has(adoptedKey)).toBe(true);
    expect(objects.has(todayKey)).toBe(true);

    // Re-save manifest, then full clear deletes manifest, adopted parts, today parts,
    // obsolete extraPartKeys, and orphaned unreferenced parts under today's prefix.
    await Effect.runPromise(storeProgressCheckpoint(bucket, manifest));
    await Effect.runPromise(
      clearProgressCheckpoint(bucket, "2026-12-26", "pyp", { extraPartKeys: [obsoleteKey] }),
    );
    expect(objects.size).toBe(0);
  });

  it("rollback safety: verbatim origin/main readProgressCheckpoint rejects every v2 manifest shape as null", async () => {
    // Verbatim origin/main (254787496) ProgressCheckpoint v1 validation logic.
    const natural = Schema.Natural.check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER));

    const LegacyProgressCheckpoint = Schema.Struct({
      version: Schema.Literal(1),
      source: IngestionSource,
      day: IngestionDay,
      crawlStartedAt: Schema.optionalKey(natural),
      cursor: Schema.Unknown,
      checkpointState: Schema.optionalKey(Schema.Unknown),
      pendingPublish: Schema.optionalKey(CensusIdentity),
      pagesProcessed: natural,
      raw: natural,
      processed: natural,
      rejected: natural,
      reportedDuplicates: natural,
      yards: Schema.Array(CensusYard),
      vehicles: Schema.Array(CensusVehicle),
      observed: Schema.Array(
        Schema.Struct({
          vin: Schema.NonEmptyString,
          locationCode: Schema.NonEmptyString,
        }),
      ),
      vehicleParts: Schema.optionalKey(natural),
      consecutiveCooldowns: Schema.optionalKey(natural),
      diagnostics: Schema.optionalKey(CheckpointDiagnostics),
    });

    const isLegacyProgressCheckpoint = Schema.is(LegacyProgressCheckpoint);
    const decodeLegacyProgressCheckpoint = Schema.decodeUnknownOption(LegacyProgressCheckpoint);
    const legacyKeys = new Set(Object.keys(LegacyProgressCheckpoint.fields));

    const legacyParseProgressCheckpoint = (text: string) => {
      let parsed: unknown;

      try {
        parsed = JSON.parse(text);
      } catch {
        return null;
      }

      if (isLegacyProgressCheckpoint(parsed)) {
        let hasExcess = false;

        for (const key in parsed) {
          if (!legacyKeys.has(key)) {
            hasExcess = true;
            break;
          }
        }

        if (!hasExcess) return parsed;
      }

      return Option.getOrNull(decodeLegacyProgressCheckpoint(parsed));
    };

    const sha = "e".repeat(64);

    const partKey = progressStreamedPartKey({
      day: "2026-12-26",
      source: "pyp",
      runId: "cf-pyp-2026-12-26-1",
      ordinal: 0,
      sha256: sha,
    });

    const variants: readonly ProgressCheckpointV2[] = [
      // 1. Mid-crawl v2 manifest with streamed parts and compact vinYards
      {
        version: 2,
        source: "pyp",
        day: "2026-12-26",
        cursor: { source: "pyp", storeIndex: 4, page: 12 },
        pagesProcessed: 12,
        raw: 1000,
        processed: 1000,
        rejected: 0,
        reportedDuplicates: 0,
        yards: [],
        vehicles: [],
        observed: [],
        streamedParts: [{ key: partKey, ordinal: 0, vehicleCount: 1000, sha256: sha }],
        vinYards: [{ locationCode: "1001", vins: ["1HGCM82633A004352"] }],
      },
      // 2. Held finished v2 manifest (holdFinishedCrawl)
      {
        version: 2,
        source: "pyp",
        day: "2026-12-26",
        cursor: { source: "pyp", storeIndex: 70, page: 0 },
        pendingPublish: {
          source: "pyp",
          day: "2026-12-26",
          runId: "cf-pyp-2026-12-26-1",
          closureSha256: "f".repeat(64),
        },
        pagesProcessed: 70,
        raw: 1000,
        processed: 1000,
        rejected: 0,
        reportedDuplicates: 0,
        yards: [],
        vehicles: [],
        observed: [],
        streamedParts: [{ key: partKey, ordinal: 0, vehicleCount: 1000, sha256: sha }],
        vinYards: [],
      },
      // 3. Deferred staged v2 manifest (pendingPublish with staged: true)
      {
        version: 2,
        source: "pyp",
        day: "2026-12-26",
        cursor: { source: "pyp", storeIndex: 70, page: 0 },
        pendingPublish: {
          source: "pyp",
          day: "2026-12-26",
          runId: "cf-pyp-2026-12-26-1",
          closureSha256: "f".repeat(64),
        },
        staged: true,
        pagesProcessed: 70,
        raw: 1000,
        processed: 1000,
        rejected: 0,
        reportedDuplicates: 0,
        yards: [],
        vehicles: [],
        observed: [],
        streamedParts: [{ key: partKey, ordinal: 0, vehicleCount: 1000, sha256: sha }],
        vinYards: [],
      },
      // 4. Empty-parts v2 manifest (<1000 inline vehicles)
      {
        version: 2,
        source: "aero",
        day: "2026-12-26",
        cursor: { page: 1 },
        pagesProcessed: 1,
        raw: 0,
        processed: 0,
        rejected: 0,
        reportedDuplicates: 0,
        yards: [],
        vehicles: [],
        observed: [],
        streamedParts: [],
        vinYards: [],
      },
    ];

    for (const variant of variants) {
      const client = fakeBucket();
      await Effect.runPromise(storeProgressCheckpoint(client, variant));

      const rawObject = await Effect.runPromise(
        client
          .get(`progress/v2/${variant.day}/${variant.source}.json`)
          .pipe(Effect.provide(RuntimeContext.phantom)),
      );

      if (!rawObject) throw new Error("Expected v2 manifest stored in R2");

      const rawText = await Effect.runPromise(
        rawObject.text().pipe(Effect.provide(RuntimeContext.phantom)),
      );

      // Verbatim origin/main MUST reject every v2 manifest as null (clean full restart,
      // never resuming a partial checkpoint or publishing a partial census).
      expect(legacyParseProgressCheckpoint(rawText)).toBeNull();
    }
  });

  it("readStreamedVehiclePart distinguishes found, missing, corrupt, and read_error results", async () => {
    const objects = new Map<string, string>();
    let failNextGet: Error | null = null;
    let failNextText: Error | null = null;

    const bucket: HandoffBucket = {
      put: (key, value) => {
        objects.set(key, toText(value));

        return Effect.succeed(null);
      },
      get: (key) =>
        Effect.suspend(() => {
          if (failNextGet !== null) {
            const err = failNextGet;
            failNextGet = null;

            return Effect.fail(err);
          }

          const value = objects.get(key);

          if (value === undefined) return Effect.succeed(null);

          return Effect.succeed({
            text: () =>
              Effect.suspend(() => {
                if (failNextText !== null) {
                  const err = failNextText;
                  failNextText = null;

                  return Effect.fail(err);
                }

                return Effect.succeed(value);
              }),
          });
        }),
    };

    const vehicle: CensusVehicle = {
      source: "pyp",
      vin: "1HGCM82633A004352",
      year: 2012,
      make: "Honda",
      model: "Civic",
      color: "Blue",
      stockNumber: "S1",
      imageUrl: null,
      availableDate: "2026-12-26",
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

    const key = progressStreamedPartKey({
      day: "2026-12-26",
      source: "pyp",
      runId: "cf-pyp-2026-12-26-1",
      ordinal: 0,
      sha256: "a".repeat(64),
    });

    // Missing object -> { status: "missing" }
    expect(await Effect.runPromise(readStreamedVehiclePart(bucket, key))).toEqual({
      status: "missing",
    });

    // Transport error on bucket.get -> { status: "read_error", message }
    failNextGet = new Error("R2 GET 503 Service Unavailable");
    expect(await Effect.runPromise(readStreamedVehiclePart(bucket, key))).toMatchObject({
      status: "read_error",
      message: expect.stringContaining("R2 GET 503 Service Unavailable"),
    });

    // Valid part -> { status: "found", vehicles }
    await Effect.runPromise(storeStreamedVehiclePart(bucket, key, [vehicle]));
    expect(await Effect.runPromise(readStreamedVehiclePart(bucket, key))).toEqual({
      status: "found",
      vehicles: [vehicle],
    });

    // Transport error on object.text() -> { status: "read_error", message }
    failNextText = new Error("R2 stream reset mid-read");
    expect(await Effect.runPromise(readStreamedVehiclePart(bucket, key))).toMatchObject({
      status: "read_error",
      message: expect.stringContaining("R2 stream reset mid-read"),
    });

    // Empty body -> { status: "corrupt", reason }
    objects.set(key, "");
    expect(await Effect.runPromise(readStreamedVehiclePart(bucket, key))).toMatchObject({
      status: "corrupt",
    });

    // Invalid JSON -> { status: "corrupt", reason }
    objects.set(key, "{not-valid-json");
    expect(await Effect.runPromise(readStreamedVehiclePart(bucket, key))).toMatchObject({
      status: "corrupt",
    });

    // Invalid schema -> { status: "corrupt", reason }
    objects.set(key, JSON.stringify([{ bogus: true }]));
    expect(await Effect.runPromise(readStreamedVehiclePart(bucket, key))).toMatchObject({
      status: "corrupt",
    });
  });

  it("readProgressCheckpoint distinguishes found, missing, corrupt, and read_error results", async () => {
    const objects = new Map<string, string>();
    let failNextGet: Error | null = null;
    let failNextText: Error | null = null;

    const bucket: HandoffBucket = {
      put: (key, value) => {
        objects.set(key, toText(value));

        return Effect.succeed(null);
      },
      get: (key) =>
        Effect.suspend(() => {
          if (failNextGet !== null) {
            const err = failNextGet;
            failNextGet = null;

            return Effect.fail(err);
          }

          const value = objects.get(key);

          if (value === undefined) return Effect.succeed(null);

          return Effect.succeed({
            text: () =>
              Effect.suspend(() => {
                if (failNextText !== null) {
                  const err = failNextText;
                  failNextText = null;

                  return Effect.fail(err);
                }

                return Effect.succeed(value);
              }),
          });
        }),
    };

    const key = "progress/v2/2026-12-26/pyp.json";

    // Missing object -> { status: "missing" }
    expect(await Effect.runPromise(readProgressCheckpoint(bucket, "2026-12-26", "pyp"))).toEqual({
      status: "missing",
    });

    // Empty cleared object -> { status: "missing" }
    objects.set(key, "");
    expect(await Effect.runPromise(readProgressCheckpoint(bucket, "2026-12-26", "pyp"))).toEqual({
      status: "missing",
    });

    // Transport error on bucket.get -> { status: "read_error", message }
    failNextGet = new Error("R2 GET 503 Service Unavailable");
    expect(
      await Effect.runPromise(readProgressCheckpoint(bucket, "2026-12-26", "pyp")),
    ).toMatchObject({
      status: "read_error",
      message: expect.stringContaining("R2 GET 503 Service Unavailable"),
    });

    const checkpoint: ProgressCheckpointV2 = {
      version: 2,
      source: "pyp",
      day: "2026-12-26",
      cursor: { source: "pyp", storeIndex: 2 },
      pagesProcessed: 10,
      raw: 1000,
      processed: 1000,
      rejected: 0,
      reportedDuplicates: 0,
      yards: [],
      vehicles: [],
      observed: [],
      streamedParts: [],
      vinYards: [],
    };

    await Effect.runPromise(storeProgressCheckpoint(bucket, checkpoint));

    // Valid manifest -> { status: "found", checkpoint }
    expect(await Effect.runPromise(readProgressCheckpoint(bucket, "2026-12-26", "pyp"))).toEqual({
      status: "found",
      checkpoint,
    });

    // Transport error on object.text() -> { status: "read_error", message }
    failNextText = new Error("R2 manifest stream reset");
    expect(
      await Effect.runPromise(readProgressCheckpoint(bucket, "2026-12-26", "pyp")),
    ).toMatchObject({
      status: "read_error",
      message: expect.stringContaining("R2 manifest stream reset"),
    });

    // Invalid JSON -> { status: "corrupt", reason }
    objects.set(key, "{not-valid-json");
    expect(
      await Effect.runPromise(readProgressCheckpoint(bucket, "2026-12-26", "pyp")),
    ).toMatchObject({ status: "corrupt" });

    // Invalid schema -> { status: "corrupt", reason }
    objects.set(key, JSON.stringify({ version: 2, bogus: true }));
    expect(
      await Effect.runPromise(readProgressCheckpoint(bucket, "2026-12-26", "pyp")),
    ).toMatchObject({ status: "corrupt" });
  });

  it("merges Kernel usage ledgers with conditional PUT etag retry so concurrent updates are never lost", async () => {
    const month = kernelUsageMonth(Date.parse("2026-12-27T01:00:00Z"));
    expect(month).toBe("2026-12");

    const key = kernelUsageKey("urgiis", month);

    const concurrentPayload = new TextEncoder().encode(
      JSON.stringify({
        version: 1,
        source: "urgiis",
        month,
        entries: [
          {
            id: "concurrent-writer",
            source: "urgiis",
            mode: "headless",
            startedAt: 500,
            endedAt: 1500,
          },
        ],
      }),
    );

    const r2 = makeEtagBucket({
      injectConflictOnce: { key, value: concurrentPayload },
    });

    await Effect.runPromise(
      mergeKernelUsageEntries(r2.bucket, "urgiis", month, [
        {
          id: "local-writer",
          source: "urgiis",
          mode: "headless",
          startedAt: 2000,
          endedAt: 3000,
        },
      ]),
    );

    expect(r2.stats()).toEqual({ putCalls: 2, preconditionFailures: 1 });
    expect(await Effect.runPromise(readKernelUsageEntries(r2.bucket, "urgiis", month))).toEqual({
      status: "found",
      entries: [
        {
          id: "concurrent-writer",
          source: "urgiis",
          mode: "headless",
          startedAt: 500,
          endedAt: 1500,
        },
        {
          id: "local-writer",
          source: "urgiis",
          mode: "headless",
          startedAt: 2000,
          endedAt: 3000,
        },
      ],
    });
  });

  it("saves a Kernel usage row again when R2 refuses a second write within a second", async () => {
    const month = "2026-12";
    const r2 = makeEtagBucket();
    let acceptedAt = 0;
    let refused = 0;
    let down = false;

    const limited: HandoffBucket = {
      ...r2.bucket,
      put: (key, value, options) =>
        Effect.suspend(() => {
          if (down || Date.now() - acceptedAt < 1_000) {
            refused += 1;

            return Effect.fail(new Error("put: Reduce your concurrent request rate (10058)"));
          }

          acceptedAt = Date.now();

          return r2.bucket.put(key, value, options);
        }),
    };

    const row = (id: string, endedAt: number) => ({
      id,
      source: "urgiis",
      mode: "headful" as const,
      startedAt: 1_000,
      endedAt,
    });

    const save = (id: string, endedAt: number) =>
      Effect.runPromise(mergeKernelUsageEntries(limited, "urgiis", month, [row(id, endedAt)]));

    await save("chunk", 9_000);
    await save("chunk", 1_000);
    await save("next", 9_000);
    expect(refused).toBe(2);
    expect(await Effect.runPromise(readKernelUsageEntries(limited, "urgiis", month))).toEqual({
      status: "found",
      entries: [row("chunk", 1_000), row("next", 9_000)],
    });

    // Refused for good: it gives up after three more tries, and says so.
    down = true;
    refused = 0;
    expect(save("lost", 9_000)).rejects.toThrow("10058");
    await Bun.sleep(3_600);
    expect(refused).toBe(4);
  }, 20_000);

  it("readKernelUsageEntries fails closed on read errors or corrupt payloads and mergeKernelUsageEntries never overwrites unreadable ledgers", async () => {
    const month = "2026-12";
    const key = kernelUsageKey("six03", month);
    const objects = new Map<string, string>();
    let putCalls = 0;
    let failNextGet: Error | null = null;
    let failNextText: Error | null = null;

    const bucket: HandoffBucket = {
      put: (k, value) => {
        putCalls += 1;
        objects.set(k, toText(value));

        return Effect.succeed({ etag: `etag-${putCalls}` });
      },
      get: (k) =>
        Effect.suspend(() => {
          if (failNextGet !== null) {
            const err = failNextGet;
            failNextGet = null;

            return Effect.fail(err);
          }

          const value = objects.get(k);

          if (value === undefined) return Effect.succeed(null);

          return Effect.succeed({
            etag: "etag-existing",
            text: () =>
              Effect.suspend(() => {
                if (failNextText !== null) {
                  const err = failNextText;
                  failNextText = null;

                  return Effect.fail(err);
                }

                return Effect.succeed(value);
              }),
          });
        }),
    };

    // Missing object -> { status: "missing" } (genuinely new UTC month).
    expect(await Effect.runPromise(readKernelUsageEntries(bucket, "six03", month))).toEqual({
      status: "missing",
    });

    // R2 GET transport error -> { status: "read_error" }, never $0.
    failNextGet = new Error("R2 GET 503 Service Unavailable");
    expect(await Effect.runPromise(readKernelUsageEntries(bucket, "six03", month))).toMatchObject({
      status: "read_error",
      message: expect.stringContaining("R2 GET 503 Service Unavailable"),
    });

    // Corrupt JSON stored in R2 -> { status: "corrupt" }, never $0, and merge MUST NOT overwrite it.
    const corruptJson = "{truncated-ledger";
    objects.set(key, corruptJson);
    expect(await Effect.runPromise(readKernelUsageEntries(bucket, "six03", month))).toMatchObject({
      status: "corrupt",
    });

    const mergeCorruptExit = await Effect.runPromiseExit(
      mergeKernelUsageEntries(bucket, "six03", month, [
        {
          id: "new-entry",
          source: "six03",
          mode: "headless",
          startedAt: 1_000,
          endedAt: 2_000,
        },
      ]),
    );

    expect(mergeCorruptExit._tag).toBe("Failure");
    expect(putCalls).toBe(0);
    expect(objects.get(key)).toBe(corruptJson);

    // Empty body or schema mismatch -> { status: "corrupt" } and merge refuses overwrite.
    for (const badPayload of [
      "",
      JSON.stringify({ version: 1, source: "allied", month, entries: [] }),
      JSON.stringify({ version: 1, source: "six03", month: "2026-11", entries: [] }),
      JSON.stringify({ version: 1, source: "six03", month, entries: [{ bogus: true }] }),
    ]) {
      objects.set(key, badPayload);
      expect(await Effect.runPromise(readKernelUsageEntries(bucket, "six03", month))).toMatchObject(
        { status: "corrupt" },
      );

      const exit = await Effect.runPromiseExit(
        mergeKernelUsageEntries(bucket, "six03", month, [
          {
            id: "new-entry",
            source: "six03",
            mode: "headless",
            startedAt: 1_000,
            endedAt: 2_000,
          },
        ]),
      );

      expect(exit._tag).toBe("Failure");
      expect(putCalls).toBe(0);
      expect(objects.get(key)).toBe(badPayload);
    }

    // Stream error on object.text() -> { status: "read_error" } and merge refuses overwrite.
    const validPayload = JSON.stringify({
      version: 1,
      source: "six03",
      month,
      entries: [
        {
          id: "existing-1",
          source: "six03",
          mode: "headless",
          startedAt: 100,
          endedAt: 200,
        },
      ],
    });

    objects.set(key, validPayload);
    failNextText = new Error("R2 stream reset mid-read");
    expect(await Effect.runPromise(readKernelUsageEntries(bucket, "six03", month))).toMatchObject({
      status: "read_error",
      message: expect.stringContaining("R2 stream reset mid-read"),
    });

    failNextText = new Error("R2 stream reset mid-merge");

    const mergeReadErrExit = await Effect.runPromiseExit(
      mergeKernelUsageEntries(bucket, "six03", month, [
        {
          id: "new-entry",
          source: "six03",
          mode: "headless",
          startedAt: 1_000,
          endedAt: 2_000,
        },
      ]),
    );

    expect(mergeReadErrExit._tag).toBe("Failure");
    expect(putCalls).toBe(0);
    expect(objects.get(key)).toBe(validPayload);
  });

  it("reads and merges AutoRecycler org geo cache in R2 with conditional PUT retry", async () => {
    const concurrentGeo = {
      orgLookup: "100__LOOKUP__100x1",
      lat: 39.7,
      lng: -86.1,
      locationName: "Yard A",
      locationCity: "Indianapolis",
      state: "Indiana",
      stateAbbr: "IN",
    };

    const newGeo = {
      orgLookup: "200__LOOKUP__200x2",
      lat: 35.2,
      lng: -80.8,
      locationName: "Yard B",
      locationCity: "Charlotte",
      state: "North Carolina",
      stateAbbr: "NC",
      address: "123 Yard Way",
    };

    const r2 = makeEtagBucket({
      injectConflictOnce: {
        key: AUTORECYCLER_ORG_GEO_KEY,
        value: new TextEncoder().encode(
          JSON.stringify({ version: 1, updatedAt: 1000, orgs: [concurrentGeo] }),
        ),
      },
    });

    await Effect.runPromise(mergeAutorecyclerOrgGeos(r2.bucket, [newGeo], 2000));

    expect(r2.stats()).toEqual({ putCalls: 2, preconditionFailures: 1 });
    expect(await Effect.runPromise(readAutorecyclerOrgGeos(r2.bucket))).toEqual([
      concurrentGeo,
      newGeo,
    ]);
  });

  it("reads, prunes expired 90-day entries, and merges Weber Brothers detail cache in R2 with conditional PUT retry", async () => {
    const nowMs = Date.parse("2026-12-27T00:00:00Z");

    const concurrentGz = new Uint8Array(
      gzipSync(
        Buffer.from(
          JSON.stringify({
            version: 1,
            updatedAt: nowMs - 10_000,
            entries: {
              "1001": { expiresAt: nowMs + 60_000, record: { id: "1001" } },
              expired: { expiresAt: nowMs - 1, record: { id: "expired" } },
            },
          }),
          "utf8",
        ),
      ),
    );

    const r2 = makeEtagBucket({
      injectConflictOnce: {
        key: WEBERBROTHERS_DETAIL_CACHE_KEY,
        value: concurrentGz,
      },
    });

    await Effect.runPromise(
      mergeWeberbrothersDetailCache(
        r2.bucket,
        {
          "1002": { expiresAt: nowMs + 120_000, record: { id: "1002" } },
        },
        nowMs,
      ),
    );

    expect(r2.stats()).toEqual({ putCalls: 2, preconditionFailures: 1 });
    expect(await Effect.runPromise(readWeberbrothersDetailCache(r2.bucket, nowMs))).toEqual({
      status: "found",
      entries: {
        "1001": { expiresAt: nowMs + 60_000, record: { id: "1001" } },
        "1002": { expiresAt: nowMs + 120_000, record: { id: "1002" } },
      },
    });
  });

  it("readWeberbrothersDetailCache distinguishes missing, corrupt, and read_error and merge never overwrites corrupt cache", async () => {
    const nowMs = Date.parse("2026-12-27T00:00:00Z");
    const objects = new Map<string, Uint8Array>();
    let putCalls = 0;
    let failNextGet: Error | null = null;

    const bucket: HandoffBucket = {
      put: (key, value) => {
        putCalls += 1;
        objects.set(key, value instanceof Uint8Array ? value : new TextEncoder().encode(value));

        return Effect.succeed({ etag: `etag-${putCalls}` });
      },
      get: (key) =>
        Effect.suspend(() => {
          if (failNextGet !== null) {
            const err = failNextGet;
            failNextGet = null;

            return Effect.fail(err);
          }

          const value = objects.get(key);

          if (value === undefined) return Effect.succeed(null);

          return Effect.succeed({
            etag: "etag-existing",
            text: () => Effect.succeed(new TextDecoder().decode(value)),
            arrayBuffer: () => Effect.succeed(new Uint8Array(value).buffer),
          });
        }),
    };

    expect(await Effect.runPromise(readWeberbrothersDetailCache(bucket, nowMs))).toEqual({
      status: "missing",
    });

    failNextGet = new Error("R2 GET 503");
    expect(await Effect.runPromise(readWeberbrothersDetailCache(bucket, nowMs))).toMatchObject({
      status: "read_error",
      message: expect.stringContaining("R2 GET 503"),
    });

    const corruptBytes = new TextEncoder().encode("not-gzip-bytes");
    objects.set(WEBERBROTHERS_DETAIL_CACHE_KEY, corruptBytes);
    expect(await Effect.runPromise(readWeberbrothersDetailCache(bucket, nowMs))).toMatchObject({
      status: "corrupt",
    });

    const mergeExit = await Effect.runPromiseExit(
      mergeWeberbrothersDetailCache(
        bucket,
        { "1002": { expiresAt: nowMs + 120_000, record: { id: "1002" } } },
        nowMs,
      ),
    );

    expect(mergeExit._tag).toBe("Failure");
    expect(putCalls).toBe(0);
    expect(objects.get(WEBERBROTHERS_DETAIL_CACHE_KEY)).toEqual(corruptBytes);
  });

  it("loads URG IIS census seed blobs from R2 prefix without altering gzipped bytes", async () => {
    const r2 = makeEtagBucket();
    const key = `${URGIIS_CENSUS_SEEDS_PREFIX}fitz/state.json-test.gz`;

    const rawPayload = JSON.stringify({
      vehicles: [],
      observedVins: [],
      checkpointState: { ok: 1 },
    });

    const gz = new Uint8Array(gzipSync(Buffer.from(rawPayload, "utf8")));
    r2.setRaw(key, gz);

    const loaded = await Effect.runPromise(readUrgiisCensusSeeds(r2.bucket));
    expect(Object.keys(loaded)).toEqual([key]);
    expect(loaded[key]?.startsWith("snapshot-gzip-v1:")).toBe(true);

    const decoded = gunzipSync(
      Buffer.from((loaded[key] ?? "").slice("snapshot-gzip-v1:".length), "base64"),
    ).toString("utf8");

    expect(decoded).toBe(rawPayload);
  });

  it("round-trips R2 checkpointState payloads, persists checkpointStatePath on v2 manifests, and honors preserveCheckpointStatePaths on clear", async () => {
    const r2 = makeEtagBucket();

    const statePath =
      "checkpoint-state/v1/autorecycler/cf-autorecycler-2026-12-27-1/a1b2c3d4-1234.json.gz";

    expect(isR2CheckpointStatePath(statePath)).toBe(true);
    expect(
      isR2CheckpointStatePath("ingestion-runs/run-1/urgiis/checkpoint-state/state.json.gz"),
    ).toBe(false);

    await Effect.runPromise(storeCheckpointState(r2.bucket, statePath, "gzip:H4sIAAAAAAAA"));
    expect(await Effect.runPromise(readCheckpointState(r2.bucket, statePath))).toEqual({
      status: "found",
      packed: "gzip:H4sIAAAAAAAA",
    });

    const manifest: ProgressCheckpointV2 = {
      version: 2,
      source: "autorecycler",
      day: "2026-12-27",
      cursor: { source: "autorecycler", phase: "ario", yardIndex: 0, statePath },
      checkpointStatePath: statePath,
      pagesProcessed: 4,
      raw: 0,
      processed: 0,
      rejected: 0,
      reportedDuplicates: 0,
      yards: [],
      vehicles: [],
      observed: [],
      streamedParts: [],
      vinYards: [],
    };

    await Effect.runPromise(storeProgressCheckpoint(r2.bucket, manifest));
    expect(
      await Effect.runPromise(readProgressCheckpoint(r2.bucket, "2026-12-27", "autorecycler")),
    ).toEqual({
      status: "found",
      checkpoint: manifest,
    });

    // Preserve specified terminal statePath when clearing (urgiis path).
    const deletableBucket: HandoffBucket = {
      ...r2.bucket,
      delete: (keys) => {
        for (const key of Array.isArray(keys) ? keys : [keys]) r2.objects.delete(key);

        return Effect.void;
      },
    };

    await Effect.runPromise(
      clearProgressCheckpoint(deletableBucket, "2026-12-27", "autorecycler", {
        preserveCheckpointStatePaths: [statePath],
      }),
    );
    expect(r2.objects.has(statePath)).toBe(true);

    // Without preservation (autorecycler publish), clearProgressCheckpoint deletes statePath.
    await Effect.runPromise(storeProgressCheckpoint(deletableBucket, manifest));
    await Effect.runPromise(clearProgressCheckpoint(deletableBucket, "2026-12-27", "autorecycler"));
    expect(r2.objects.has(statePath)).toBe(false);
  });

  it("readCheckpointState distinguishes found, missing, corrupt, and read_error results without returning null on R2 failures", async () => {
    const objects = new Map<string, string>();
    let failNextGet: Error | null = null;
    let failNextText: Error | null = null;

    const bucket: HandoffBucket = {
      put: (key, value) => {
        objects.set(key, toText(value));

        return Effect.succeed(null);
      },
      get: (key) =>
        Effect.suspend(() => {
          if (failNextGet !== null) {
            const err = failNextGet;
            failNextGet = null;

            return Effect.fail(err);
          }

          const value = objects.get(key);

          if (value === undefined) return Effect.succeed(null);

          return Effect.succeed({
            text: () =>
              Effect.suspend(() => {
                if (failNextText !== null) {
                  const err = failNextText;
                  failNextText = null;

                  return Effect.fail(err);
                }

                return Effect.succeed(value);
              }),
          });
        }),
    };

    const key = "terminal-checkpoint-state/v1/urgiis/run-1/00000000-0001.json.gz";

    expect(await Effect.runPromise(readCheckpointState(bucket, key))).toEqual({
      status: "missing",
    });

    failNextGet = new Error("R2 GET 503 Service Unavailable");
    expect(await Effect.runPromise(readCheckpointState(bucket, key))).toMatchObject({
      status: "read_error",
      message: expect.stringContaining("R2 GET 503 Service Unavailable"),
    });

    await Effect.runPromise(storeCheckpointState(bucket, key, "gzip:H4sIAAAAAAAA"));
    expect(await Effect.runPromise(readCheckpointState(bucket, key))).toEqual({
      status: "found",
      packed: "gzip:H4sIAAAAAAAA",
    });

    failNextText = new Error("R2 stream reset mid-read");
    expect(await Effect.runPromise(readCheckpointState(bucket, key))).toMatchObject({
      status: "read_error",
      message: expect.stringContaining("R2 stream reset mid-read"),
    });

    objects.set(key, "");
    expect(await Effect.runPromise(readCheckpointState(bucket, key))).toMatchObject({
      status: "corrupt",
    });

    objects.set(key, "gzip:");
    expect(await Effect.runPromise(readCheckpointState(bucket, key))).toMatchObject({
      status: "corrupt",
    });

    objects.set(key, "{not-valid-json");
    expect(await Effect.runPromise(readCheckpointState(bucket, key))).toMatchObject({
      status: "corrupt",
    });
  });

  it("keeps terminal checkpoint states under a dedicated prefix outside every R2 lifecycle expiry rule", () => {
    const ephemeralPath = `${R2_EPHEMERAL_CHECKPOINT_STATE_PREFIX}urgiis/run-1/00000000-0001.json.gz`;
    const terminalPath = `${R2_TERMINAL_CHECKPOINT_STATE_PREFIX}urgiis/run-1/00000000-0002.json.gz`;
    const legacyBlobPath = "ingestion-runs/run-1/urgiis/checkpoint-state/state.json.gz";

    expect(isR2EphemeralCheckpointStatePath(ephemeralPath)).toBe(true);
    expect(isR2TerminalCheckpointStatePath(ephemeralPath)).toBe(false);
    expect(isR2CheckpointStatePath(ephemeralPath)).toBe(true);

    expect(isR2EphemeralCheckpointStatePath(terminalPath)).toBe(false);
    expect(isR2TerminalCheckpointStatePath(terminalPath)).toBe(true);
    expect(isR2CheckpointStatePath(terminalPath)).toBe(true);

    expect(isR2EphemeralCheckpointStatePath(legacyBlobPath)).toBe(false);
    expect(isR2TerminalCheckpointStatePath(legacyBlobPath)).toBe(false);
    expect(isR2CheckpointStatePath(legacyBlobPath)).toBe(false);

    // Ephemeral pass checkpoint states ARE covered by the 7-day expiry lifecycle rule.
    expect(
      HANDOFF_SNAPSHOTS_LIFECYCLE_RULES.some((rule) => ephemeralPath.startsWith(rule.prefix)),
    ).toBe(true);

    // Terminal checkpoint states and terminal cursors MUST NOT match ANY R2 expiry rule.
    for (const rule of HANDOFF_SNAPSHOTS_LIFECYCLE_RULES) {
      expect(terminalPath.startsWith(rule.prefix)).toBe(false);
      expect(terminalCursorKey("urgiis").startsWith(rule.prefix)).toBe(false);
    }
  });
});
