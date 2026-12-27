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
    retryLaterCount: 0,
    phase: "crawling",
    waiting: [],
    doneKeys: ["page-1", "page-2"],
    pageAttempts: {},
    closingCandidates: [],
    closingFailedPageKeys: [],
    counts: EngineProgress.emptyCounts(),
    sourceClaimedTotal: null,
    partRecords: [],
    enrichmentDiscrepancies: [],
    closingEnrichmentDiscrepancies: [],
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

describe("EngineProgress & single R2 cursor format", () => {
  test("stores cars, receipts, and cursor state in content-addressed engine-progress/v1 R2 objects", async () => {
    const store = createInMemoryPartStore();
    const scope = { source: "pickers" as const, day: "2026-12-27" as const, runId: "run-1" };

    const vehicles: readonly StagedVehicleEntry[] = [
      {
        identityKey: "1HGCM82633A000001",
        pageKey: "listing-1",
        partKey: "__yard__",
        vehicle: makeVehicle("1HGCM82633A000001"),
      },
      {
        identityKey: "1HGCM82633A000002",
        pageKey: "listing-1",
        partKey: "__yard__",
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

    expect(packed.envelope.version).toBe(1);
    expect(packed.envelope.cursorKey).toContain(`${ENGINE_PROGRESS_R2_PREFIX}/`);
    expect(packed.exceededSoftLimit).toBe(false);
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

  test("warns at 50% of soft limit (512 KiB) and unpacks cleanly from R2", async () => {
    const store = createInMemoryPartStore();
    const highEntropyPayload = randomBytes(560 * 1024).toString("base64");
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

    expect(packed.exceededSoftLimit).toBe(false);
    expect(warnings.length).toBeGreaterThanOrEqual(1);
    expect(warnings[0]).toContain("warning threshold");

    const unpacked = await Effect.runPromise(EngineProgress.unpackCursor(packed.envelope, store));
    expect(unpacked.runId).toBe(progress.runId);
    expect(unpacked.sourceState).toEqual({ blob: highEntropyPayload });
  });

  test("never fails past 1 MiB soft limit: keeps tiny R2 pointer envelope and resumes in fresh container", async () => {
    const store = createInMemoryPartStore();
    const hugeState = randomBytes(1_200 * 1024).toString("base64");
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

    expect(packed.exceededSoftLimit).toBe(true);
    expect(packed.envelope.cursorKey).toContain(`${ENGINE_PROGRESS_R2_PREFIX}/`);
    expect(store.keys()).toContain(packed.envelope.cursorKey);
    expect(JSON.stringify(packed.envelope).length).toBeLessThan(1_024);
    expect(warnings.some((msg) => msg.includes("soft limit"))).toBe(true);

    const wireEnvelope = structuredClone(packed.envelope);
    const resumed = await Effect.runPromise(EngineProgress.unpackCursor(wireEnvelope, store));

    expect(resumed.doneKeys).toEqual(["p-1", "p-2", "p-3"]);
    expect(resumed.sourceState).toEqual({ huge: hugeState });
  });
});
