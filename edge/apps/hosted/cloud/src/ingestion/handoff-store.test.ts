import { describe, expect, it } from "bun:test";
import { RuntimeContext } from "alchemy";
import { IngestionSource } from "@junkyard-index/inventory/source";
import { Effect, Option, Schema } from "effect";
import { CensusIdentity, CensusVehicle, CensusYard } from "../publication/contracts.ts";
import { IngestionDay } from "./contracts.ts";
import {
  clearProgressCheckpoint,
  diagnosticsLatestKey,
  diagnosticsRunKey,
  handoffKey,
  parseDiagnosticsPath,
  parseHandoffPath,
  progressStreamedPartKey,
  readHandoffSnapshot,
  readProgressCheckpoint,
  readRunDiagnostics,
  readStreamedVehiclePart,
  readTerminalCursor,
  storeHandoffSnapshot,
  storeProgressCheckpoint,
  storeRunDiagnostics,
  storeStreamedVehiclePart,
  storeTerminalCursor,
  terminalCursorKey,
  type HandoffBucket,
  type HandoffSnapshot,
  type ProgressCheckpoint,
  type ProgressCheckpointV2,
} from "./handoff-store.ts";
import { CheckpointDiagnostics, type RunDiagnostics } from "./run-diagnostics.ts";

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
        objects.set(key, value);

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
        objects.set(key, value);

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
        objects.set(key, value);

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
});
