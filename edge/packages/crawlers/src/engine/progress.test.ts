import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { Effect } from "effect";
import { ENGINE_LIMITS } from "./limits.ts";
import {
  ENGINE_PROGRESS_R2_PREFIX,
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
    ...overrides,
  };
}

describe("EngineProgress & R2 spill", () => {
  test("stores cars and page receipts in content-addressed engine-progress/v1 R2 parts, never inline in cursor", async () => {
    const store = createInMemoryPartStore();
    const scope = { source: "pickers" as const, day: "2026-12-27" as const, runId: "run-1" };

    const vehicles: readonly StagedVehicleEntry[] = [
      {
        identityKey: "1HGCM82633A000001",
        pageKey: "listing-1",
        vehicle: makeVehicle("1HGCM82633A000001"),
      },
      {
        identityKey: "1HGCM82633A000002",
        pageKey: "listing-1",
        vehicle: makeVehicle("1HGCM82633A000002"),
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

    expect(vehicleRef.key.startsWith(`${ENGINE_PROGRESS_R2_PREFIX}/`)).toBe(true);
    expect(vehicleRef.key).toContain(vehicleRef.sha256.slice(0, 12));
    expect(receiptRef.key).toContain(receiptRef.sha256.slice(0, 12));

    const progress = makeBaseProgress({
      vehicleParts: [vehicleRef],
      receiptParts: [receiptRef],
      doneKeys: ["listing-1"],
    });

    const packed = await Effect.runPromise(EngineProgress.packCursor(progress, store));

    expect(packed.envelope.encoding).toBe("json-v1");
    expect(packed.spilledToR2).toBe(false);
    expect(packed.envelope.lifetime.restartsThisAttempt).toBe(0);
    expect(JSON.stringify(packed.envelope)).not.toContain("1HGCM82633A000001");
    expect(JSON.stringify(packed.envelope)).not.toContain("b".repeat(64));

    const roundTrippedVehicles = await Effect.runPromise(
      EngineProgress.readVehiclePart(store, vehicleRef),
    );

    const roundTrippedReceipts = await Effect.runPromise(
      EngineProgress.readReceiptPart(store, receiptRef),
    );

    expect(roundTrippedVehicles).toHaveLength(2);
    expect(roundTrippedReceipts).toEqual(receipts);
  });

  test("warns at 50% of soft limit (512 KiB) and stays inline under 1 MiB", async () => {
    const store = createInMemoryPartStore();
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
      expect(packed.envelope.cursorSpillKey).toContain(`${ENGINE_PROGRESS_R2_PREFIX}/`);
      expect(store.keys()).toContain(packed.envelope.cursorSpillKey);
    }

    expect(warnings.some((msg) => msg.includes("spilled cursor state cleanly to R2"))).toBe(true);

    const wireEnvelope = structuredClone(packed.envelope);
    const resumed = await Effect.runPromise(EngineProgress.unpackCursor(wireEnvelope, store));

    expect(resumed.doneKeys).toEqual(["p-1", "p-2", "p-3"]);
    expect(resumed.sourceState).toEqual({ huge: hugeState });
  });
});
