import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { Effect } from "effect";
import { ENGINE_LIMITS } from "./limits.ts";
import {
  EngineProgress,
  createInMemoryPartStore,
  type CompletedPageReceipt,
  type EngineProgressV1,
  type StagedVehicleEntry,
} from "./progress.ts";
import type { CensusVehicle } from "./public.ts";

function makeVehicle(vin: string, locationCode = "yard-a"): CensusVehicle {
  return {
    source: "pickers",
    vin,
    year: 2018,
    make: "HONDA",
    model: "CIVIC",
    color: "BLUE",
    stockNumber: "STK000001",
    imageUrl: null,
    availableDate: "2026-12-20",
    locationCode,
    locationName: "Test Yard",
    locationCity: "Austin",
    state: "Texas",
    stateAbbr: "TX",
    lat: 30.2672,
    lng: -97.7431,
    section: "A",
    row: "12",
    space: "4",
    detailsUrl: "https://example.test/car/1",
    partsUrl: null,
    pricesUrl: null,
    engine: "2.0L",
    trim: "EX",
    transmission: "Automatic",
  };
}

function makeBaseProgress(overrides?: Partial<EngineProgressV1>): EngineProgressV1 {
  return {
    version: 1,
    source: "pickers",
    day: "2026-12-27",
    runId: "run-progress-1",
    startedAt: 1_700_000_000_000,
    lifetimeExpiresAt: 1_700_000_000_000 + ENGINE_LIMITS.censusLifetimeMs,
    restartsThisAttempt: 0,
    phase: "crawling",
    waiting: [],
    doneKeys: ["page-1", "page-2"],
    closingCandidates: [],
    counts: EngineProgress.emptyCounts(),
    yardStats: [],
    unreadableSlices: [],
    enrichmentDiscrepancies: [],
    guardFailures: [],
    transportBlockedYards: [],
    discoveredYards: [],
    vehicleParts: [],
    closingVehicleParts: [],
    observedVinParts: [],
    receiptParts: [],
    carryFingerprints: [],
    ...overrides,
  };
}

describe("EngineProgress & R2 spill", () => {
  test("stores cars and page receipts in R2 parts, never inline in cursor", async () => {
    const store = createInMemoryPartStore();
    const scope = { source: "pickers" as const, day: "2026-12-27" as const, runId: "run-1" };

    const vehicles: readonly StagedVehicleEntry[] = [
      { identityKey: "1HGCM82633A000001", vehicle: makeVehicle("1HGCM82633A000001") },
      {
        identityKey: "1HGCM82633A000002",
        vehicle: makeVehicle("1HGCM82633A000002"),
        preservedLastSeenAt: 1_700_000_000_000,
      },
    ];

    const receipts: readonly CompletedPageReceipt[] = [
      {
        key: "listing-1",
        kind: "listing",
        yardCode: "yard-a",
        sliceKey: null,
        requestSha256: "a".repeat(64),
        bodySha256: "b".repeat(64),
        bytes: 4096,
        rowCount: 2,
        claimedTotal: 2,
        status: 200,
        cfCacheStatus: "MISS",
        ageSeconds: 0,
        completedAt: 1_700_000_001_000,
      },
    ];

    const vehicleRef = await Effect.runPromise(
      EngineProgress.writeVehiclePart(store, scope, 0, vehicles),
    );

    const receiptRef = await Effect.runPromise(
      EngineProgress.writeReceiptPart(store, scope, 0, receipts),
    );

    const progress = makeBaseProgress({
      vehicleParts: [vehicleRef],
      receiptParts: [receiptRef],
      doneKeys: ["listing-1"],
    });

    const packed = await Effect.runPromise(EngineProgress.packCursor(progress, store));

    expect(packed.envelope.encoding).toBe("json-v1");
    expect(packed.spilledToR2).toBe(false);
    expect(JSON.stringify(packed.envelope)).not.toContain("1HGCM82633A000001");
    expect(JSON.stringify(packed.envelope)).not.toContain("b".repeat(64));

    const roundTrippedVehicles = await Effect.runPromise(
      EngineProgress.readVehiclePart(store, vehicleRef),
    );

    const roundTrippedReceipts = await Effect.runPromise(
      EngineProgress.readReceiptPart(store, receiptRef),
    );

    expect(roundTrippedVehicles).toHaveLength(2);
    expect(roundTrippedVehicles[1]?.preservedLastSeenAt).toBe(1_700_000_000_000);
    expect(roundTrippedReceipts).toEqual(receipts);
  });

  test("warns at 50% of soft limit (512 KiB) and stays inline under 1 MiB", async () => {
    const store = createInMemoryPartStore();
    // ~420 KiB of incompressible random bytes encodes to ~560 KiB base64 (> 512 KiB warn, < 1 MiB spill)
    const highEntropyPayload = randomBytes(420 * 1024).toString("base64");
    const warnings: string[] = [];

    const progress = makeBaseProgress({
      sourceState: { blob: highEntropyPayload },
    });

    const packed = await Effect.runPromise(
      EngineProgress.packCursor(progress, store, {
        onWarning: (warning) => {
          warnings.push(warning);
        },
      }),
    );

    expect(packed.envelope.encoding).toBe("gzip-base64-v1");
    expect(packed.spilledToR2).toBe(false);
    expect(warnings.length).toBeGreaterThanOrEqual(1);
    expect(warnings[0]).toContain("50% warning threshold");

    const unpacked = await Effect.runPromise(EngineProgress.unpackCursor(packed.envelope, store));
    expect(unpacked.runId).toBe(progress.runId);
    expect(unpacked.sourceState).toEqual({ blob: highEntropyPayload });
  });

  test("spills cleanly to R2 past 1 MiB soft limit without failing and resumes in fresh container", async () => {
    const store = createInMemoryPartStore();
    // ~900 KiB of incompressible random bytes -> > 1.2 MiB wire base64 (> 1 MiB soft limit)
    const hugeState = randomBytes(900 * 1024).toString("base64");
    const warnings: string[] = [];

    const progress = makeBaseProgress({
      doneKeys: ["p-1", "p-2", "p-3"],
      sourceState: { huge: hugeState },
    });

    const packed = await Effect.runPromise(
      EngineProgress.packCursor(progress, store, {
        onWarning: (warning) => {
          warnings.push(warning);
        },
      }),
    );

    expect(packed.spilledToR2).toBe(true);
    expect(packed.envelope.encoding).toBe("r2-spill-v1");

    if (packed.envelope.encoding === "r2-spill-v1") {
      expect(packed.envelope.cursorSpillKey).toContain("cursor-spill-");
      expect(store.keys()).toContain(packed.envelope.cursorSpillKey);
    }

    expect(warnings.some((msg) => msg.includes("spilled cursor state cleanly to R2"))).toBe(true);

    // Simulate fresh container: serialize envelope to JSON and unpack purely from R2 store
    const wireEnvelope = JSON.parse(JSON.stringify(packed.envelope));
    const resumed = await Effect.runPromise(EngineProgress.unpackCursor(wireEnvelope, store));

    expect(resumed.doneKeys).toEqual(["p-1", "p-2", "p-3"]);
    expect(resumed.sourceState).toEqual({ huge: hugeState });
  });

  test("persists and loads carry baseline and TTL-checked KV cache entries in R2", async () => {
    const store = createInMemoryPartStore();
    const scope = { source: "urgiis" as const, day: "2026-12-27" as const, runId: "run-carry" };

    const saved = await Effect.runPromise(
      EngineProgress.saveCarryBaseline(store, scope, [
        { key: "ford::f150", hash: "abc123", count: 42 },
      ]),
    );

    const loaded = await Effect.runPromise(EngineProgress.loadCarryBaseline(store, saved.key));
    expect(loaded.get("ford::f150")).toEqual({ hash: "abc123", count: 42 });

    await Effect.runPromise(
      EngineProgress.writeKvEntry(
        store,
        "weberbrothers",
        "detail:1001",
        { vin: "1HGCM82633A000001", trim: "LX" },
        2_000,
      ),
    );

    const hit = await Effect.runPromise(
      EngineProgress.readKvEntry(store, "weberbrothers", "detail:1001", 1_500),
    );

    const expired = await Effect.runPromise(
      EngineProgress.readKvEntry(store, "weberbrothers", "detail:1001", 2_000),
    );

    expect(hit).toEqual({ vin: "1HGCM82633A000001", trim: "LX" });
    expect(expired).toBeNull();
  });
});
