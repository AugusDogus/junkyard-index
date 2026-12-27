import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";
import { VerifiedYardOutcomes } from "./brand.ts";
import { ENGINE_LIMITS } from "./limits.ts";
import { EngineProgress, createInMemoryPartStore } from "./progress.ts";
import {
  PageBody,
  VehicleResult,
  documentedOverride,
  type CensusVehicle,
  type IngestionDay,
  type IngestionSource,
  type PaginationStructure,
  type SourceDefinition,
  type YardDefinition,
} from "./public.ts";
import {
  FaultScenario,
  compareParity,
  replayRecordedRun,
  yardStatusesFromOutcomes,
  type RecordedPageEntry,
  type RecordedRun,
} from "./replay.ts";
import { ChunkRunOutcome, runEngineChunk } from "./runner.ts";
import type { TransportAdapter } from "./transport.ts";

const RowSchema = Schema.Struct({
  vin: Schema.String,
  year: Schema.Int,
  make: Schema.String,
  model: Schema.String,
  row: Schema.String,
});

const PagePayloadSchema = Schema.Struct({
  yardCode: Schema.String,
  rows: Schema.Array(RowSchema),
  nextUrl: Schema.NullOr(Schema.String),
  claimedTotal: Schema.NullOr(Schema.Int),
});

type RowItem = typeof RowSchema.Type;

const decodePayload = Schema.decodeUnknownSync(Schema.fromJsonString(PagePayloadSchema));

function makeYard(code: string, initialMinimumCount = 1): YardDefinition {
  return {
    code,
    name: `Yard ${code}`,
    operator: "Replay Operator",
    address: "100 Replay Rd",
    city: "Austin",
    state: "TX",
    stateName: "Texas",
    postalCode: "78701",
    lat: 30.2672,
    lng: -97.7431,
    websiteUrl: `https://replay.test/${code}`,
    phone: "555-0100",
    email: null,
    service: { kind: "self_service" },
    initialMinimumCount,
  };
}

function makeVehicle(source: IngestionSource, row: RowItem, yard: YardDefinition): CensusVehicle {
  return {
    source,
    vin: row.vin,
    year: row.year,
    make: row.make,
    model: row.model,
    color: "SILVER",
    stockNumber: row.vin.slice(-6),
    imageUrl: null,
    availableDate: "2026-12-20",
    locationCode: yard.code,
    locationName: yard.name,
    locationCity: yard.city,
    state: yard.stateName,
    stateAbbr: yard.state,
    lat: yard.lat ?? 0,
    lng: yard.lng ?? 0,
    section: null,
    row: row.row,
    space: null,
    detailsUrl: `https://replay.test/${yard.code}/${row.vin}`,
    partsUrl: null,
    pricesUrl: null,
    engine: null,
    trim: null,
    transmission: null,
  };
}

function makeRecordedEntry(input: {
  readonly source: IngestionSource;
  readonly day: IngestionDay;
  readonly runId: string;
  readonly pageSeq: number;
  readonly url: string;
  readonly bodyText: string;
  readonly headers?: Readonly<Record<string, string>> | undefined;
}): RecordedPageEntry {
  const bytes = Buffer.byteLength(input.bodyText, "utf8");
  const sha = createHash("sha256").update(input.bodyText, "utf8").digest("hex");

  return {
    envelope: {
      version: 1,
      source: input.source,
      day: input.day,
      runId: input.runId,
      chunkSeq: 0,
      pageSeq: input.pageSeq,
      capturedAt: 1_700_000_000_000 + input.pageSeq * 1_000,
      transport: "http",
      request: {
        method: "GET",
        url: input.url,
        contentType: null,
        bodySha256: null,
        bodyPreview: null,
        headers: {},
      },
      response: {
        status: 200,
        finalUrl: input.url,
        redirected: false,
        contentType: "application/json",
        headers: input.headers ?? { "content-type": "application/json" },
        rawBytes: bytes,
        compressedBytes: bytes,
        bodySha256: sha,
        bodyKey: `recordings/v1/${input.day}/${input.source}/${input.runId}/pages/${input.pageSeq}.body.gz`,
        truncated: false,
      },
      durationMs: 25,
    },
    bodyText: input.bodyText,
  };
}

function buildTestSource(options: {
  readonly source?: IngestionSource | undefined;
  readonly yards: readonly YardDefinition[];
  readonly pagination: PaginationStructure;
  readonly sharedOriginGroup?: string | undefined;
  readonly censusLifetimeMs?: { readonly value: number; readonly reason: string } | undefined;
}): SourceDefinition<RowItem, undefined> {
  const source = options.source ?? "northwest";

  return {
    source,
    yards: { kind: "static", yards: options.yards },
    site: {
      baseUrl: "https://replay.test",
      platform: "test-paged",
      sharedOriginGroup: options.sharedOriginGroup,
      transport: "http",
      limits:
        options.censusLifetimeMs !== undefined
          ? { censusLifetimeMs: options.censusLifetimeMs }
          : undefined,
    },
    pagination: options.pagination,
    start: () => ({
      pages: options.yards.map((yard) => ({
        key: `${yard.code}-p1`,
        kind: "listing" as const,
        url: `https://replay.test/${yard.code}/page/1`,
        expectedMime: "application/json" as const,
        yardCode: yard.code,
      })),
      initialState: undefined,
    }),
    read: async (page, body) => {
      const text = await PageBody.readText(body);
      const parsed = decodePayload(text);

      return {
        cars: parsed.rows.map((row) => ({
          yardCode: parsed.yardCode,
          identityKey: row.vin,
          row,
        })),
        next:
          parsed.nextUrl !== null
            ? [
                {
                  key: `${parsed.yardCode}-p2`,
                  kind: "listing",
                  url: parsed.nextUrl,
                  expectedMime: "application/json",
                  yardCode: parsed.yardCode,
                },
              ]
            : undefined,
        claimedTotal:
          parsed.claimedTotal !== null ? { scope: "yard", count: parsed.claimedTotal } : undefined,
        empty: parsed.rows.length === 0 ? { kind: "confirmed-empty" } : undefined,
      };
    },
    toVehicle: (row, yard) => VehicleResult.accepted(makeVehicle(source, row, yard)),
  };
}

function buildTwoPageRecording(
  source: IngestionSource,
  yards: readonly YardDefinition[],
  day: IngestionDay = "2026-12-27",
  runId = "run-replay",
): RecordedRun {
  const pages: RecordedPageEntry[] = [];
  let seq = 0;

  for (const yard of yards) {
    const p1Rows: RowItem[] = Array.from({ length: 5 }, (_, idx) => ({
      vin: `1HGCM82633A${yard.code.slice(0, 1).toUpperCase()}0000${idx}`,
      year: 2018,
      make: "HONDA",
      model: "CIVIC",
      row: String(idx + 1),
    }));

    const p2Rows: RowItem[] = Array.from({ length: 5 }, (_, idx) => ({
      vin: `1HGCM82633A${yard.code.slice(0, 1).toUpperCase()}0000${idx + 5}`,
      year: 2019,
      make: "TOYOTA",
      model: "COROLLA",
      row: String(idx + 6),
    }));

    pages.push(
      makeRecordedEntry({
        source,
        day,
        runId,
        pageSeq: seq++,
        url: `https://replay.test/${yard.code}/page/1`,
        bodyText: JSON.stringify({
          yardCode: yard.code,
          rows: p1Rows,
          nextUrl: `https://replay.test/${yard.code}/page/2`,
          claimedTotal: 10,
        }),
      }),
    );

    pages.push(
      makeRecordedEntry({
        source,
        day,
        runId,
        pageSeq: seq++,
        url: `https://replay.test/${yard.code}/page/2`,
        bodyText: JSON.stringify({
          yardCode: yard.code,
          rows: p2Rows,
          nextUrl: null,
          claimedTotal: 10,
        }),
      }),
    );
  }

  return { source, day, runId, pages };
}

describe("All 10 required engine failure replays + parity comparison", () => {
  test("1. Timeout: solo origin retries transient timeout and succeeds; persistent timeout isolates yard without misclassifying as refusal", async () => {
    const yardA = makeYard("alpha");
    const yardB = makeYard("beta");

    const def = buildTestSource({
      yards: [yardA, yardB],
      pagination: { kind: "paged-list", closingScope: "full-yard" },
    });

    const recording = buildTwoPageRecording("northwest", [yardA, yardB]);

    // Transient 1-shot timeout at page 0 recovers via solo-origin retry
    const recovered = await Effect.runPromise(
      replayRecordedRun({
        definition: def,
        recording,
        faults: [FaultScenario.Timeout({ atPageSeq: 0, repeatCount: 1 })],
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(recovered.finalOutcome)).toBe(true);
    expect(recovered.vehicles).toHaveLength(20);

    // Persistent timeout on yard alpha isolates alpha as KeptYard while beta still publishes
    const isolated = await Effect.runPromise(
      replayRecordedRun({
        definition: def,
        recording,
        faults: [FaultScenario.Timeout({ atPageSeq: 0, repeatCount: 5 })],
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(isolated.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(isolated.finalOutcome)) {
      const statuses = yardStatusesFromOutcomes(isolated.finalOutcome.outcomes);
      expect(statuses.get("alpha")).toBe("KeptYard");
      expect(statuses.get("beta")).toBe("AcceptedYard");
    }
  });

  test("2. HTTP 403 Refusal: single-yard returns RetryLater (NOT terminal rejection); multi-yard isolates blocked yard and publishes sibling", async () => {
    const yardA = makeYard("alpha");

    const singleDef = buildTestSource({
      yards: [yardA],
      pagination: { kind: "paged-list", closingScope: "full-yard" },
    });

    const singleRec = buildTwoPageRecording("northwest", [yardA]);

    const singleResult = await Effect.runPromise(
      replayRecordedRun({
        definition: singleDef,
        recording: singleRec,
        faults: [FaultScenario.HttpStatus({ atPageSeq: 0, status: 403 })],
      }),
    );

    // Refinement #3: all yards KeptYard due to transport block -> RetryLater, NEVER terminal rejection!
    expect(ChunkRunOutcome.$is("RetryLater")(singleResult.finalOutcome)).toBe(true);

    const yardB = makeYard("beta");

    const multiDef = buildTestSource({
      yards: [yardA, yardB],
      pagination: { kind: "paged-list", closingScope: "full-yard" },
    });

    const multiResult = await Effect.runPromise(
      replayRecordedRun({
        definition: multiDef,
        recording: buildTwoPageRecording("northwest", [yardA, yardB]),
        faults: [FaultScenario.HttpStatus({ atPageSeq: 0, status: 403 })],
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(multiResult.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(multiResult.finalOutcome)) {
      const statuses = yardStatusesFromOutcomes(multiResult.finalOutcome.outcomes);
      expect(statuses.get("alpha")).toBe("KeptYard");
      expect(statuses.get("beta")).toBe("AcceptedYard");
    }
  });

  test("3. HTTP 429 RateLimited: solo origin short Retry-After retries in place; shared-origin group defers chunk with 15-min cap", async () => {
    const yard = makeYard("alpha");

    const soloDef = buildTestSource({
      yards: [yard],
      pagination: { kind: "paged-list", closingScope: "full-yard" },
    });

    const recording = buildTwoPageRecording("northwest", [yard]);

    const soloRecovered = await Effect.runPromise(
      replayRecordedRun({
        definition: soloDef,
        recording,
        faults: [
          FaultScenario.HttpStatus({ atPageSeq: 0, status: 429, retryAfter: "5", repeatCount: 1 }),
        ],
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(soloRecovered.finalOutcome)).toBe(true);
    expect(soloRecovered.vehicles).toHaveLength(10);

    const sharedDef = buildTestSource({
      yards: [yard],
      pagination: { kind: "paged-list", closingScope: "full-yard" },
      sharedOriginGroup: "urg-shared-alb",
    });

    const sharedDeferred = await Effect.runPromise(
      replayRecordedRun({
        definition: sharedDef,
        recording,
        faults: [
          FaultScenario.HttpStatus({
            atPageSeq: 0,
            status: 429,
            retryAfter: "3600",
            repeatCount: 1,
          }),
        ],
      }),
    );

    expect(ChunkRunOutcome.$is("Defer")(sharedDeferred.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Defer")(sharedDeferred.finalOutcome)) {
      expect(sharedDeferred.finalOutcome.deferMs).toBe(15 * 60 * 1_000);
    }
  });

  test("4. HTTP 5xx: transient 503 retries and succeeds; persistent 500 isolates yard / RetryLater", async () => {
    const yard = makeYard("alpha");

    const def = buildTestSource({
      yards: [yard],
      pagination: { kind: "paged-list", closingScope: "full-yard" },
    });

    const recording = buildTwoPageRecording("northwest", [yard]);

    const recovered = await Effect.runPromise(
      replayRecordedRun({
        definition: def,
        recording,
        faults: [FaultScenario.HttpStatus({ atPageSeq: 0, status: 503, repeatCount: 1 })],
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(recovered.finalOutcome)).toBe(true);

    const persistent500 = await Effect.runPromise(
      replayRecordedRun({
        definition: def,
        recording,
        faults: [FaultScenario.HttpStatus({ atPageSeq: 0, status: 500, repeatCount: 5 })],
      }),
    );

    expect(ChunkRunOutcome.$is("RetryLater")(persistent500.finalOutcome)).toBe(true);
  });

  test("5. TruncatedBody: never silently accepted; isolates yard as KeptYard / RetryLater", async () => {
    const yard = makeYard("alpha");

    const def = buildTestSource({
      yards: [yard],
      pagination: { kind: "paged-list", closingScope: "full-yard" },
    });

    const result = await Effect.runPromise(
      replayRecordedRun({
        definition: def,
        recording: buildTwoPageRecording("northwest", [yard]),
        faults: [FaultScenario.TruncatedBody({ atPageSeq: 0, truncateAtBytes: 24 })],
      }),
    );

    expect(ChunkRunOutcome.$is("RetryLater")(result.finalOutcome)).toBe(true);
  });

  test("6. Expired-progress audit scenarios (24h default / 72h URG): 1st expiry clears cleanly & restarts once; 2nd expiry fails normally", async () => {
    const yard = makeYard("calton-yard");

    const defaultDef = buildTestSource({
      source: "calton",
      yards: [yard],
      pagination: { kind: "paged-list", closingScope: "full-yard" },
    });

    const recording = buildTwoPageRecording("calton", [yard]);

    // 6a. 23h59m59s does NOT expire under the 24h default (safe for calton, spartan, hollanderstores)
    const almostExpired = await Effect.runPromise(
      replayRecordedRun({
        definition: defaultDef,
        recording,
        faults: [
          FaultScenario.FreshContainerEveryPage(),
          FaultScenario.ExpiredProgress({
            afterPageSeq: 0,
            advanceClockMs: 24 * 60 * 60 * 1_000 - 1_000,
          }),
        ],
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(almostExpired.finalOutcome)).toBe(true);
    expect(almostExpired.totalRestartsFromExpiry).toBe(0);

    // 6b. 24h + 1ms on resumed checkpoint clears old parts cleanly and restarts ONCE without burning a failed attempt
    const restartedOnce = await Effect.runPromise(
      replayRecordedRun({
        definition: defaultDef,
        recording,
        faults: [
          FaultScenario.FreshContainerEveryPage(),
          FaultScenario.ExpiredProgress({
            afterPageSeq: 0,
            advanceClockMs: ENGINE_LIMITS.censusLifetimeMs + 1,
          }),
        ],
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(restartedOnce.finalOutcome)).toBe(true);
    expect(restartedOnce.totalRestartsFromExpiry).toBe(1);
    expect(restartedOnce.vehicles).toHaveLength(10);

    // 6c. Closing-phase expiry clears stale opening parts and restarts once cleanly
    const closingExpired = await Effect.runPromise(
      replayRecordedRun({
        definition: defaultDef,
        recording,
        faults: [
          FaultScenario.FreshContainerEveryPage(),
          FaultScenario.ExpiredProgress({
            afterPageSeq: 2,
            advanceClockMs: ENGINE_LIMITS.censusLifetimeMs + 5_000,
          }),
        ],
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(closingExpired.finalOutcome)).toBe(true);
    expect(closingExpired.totalRestartsFromExpiry).toBe(1);
    expect(closingExpired.vehicles).toHaveLength(10);

    // 6d. URG 72h documented override survives 48h without expiring, and restarts cleanly at 72h+1ms
    const urgDef = buildTestSource({
      source: "urgiis",
      yards: [yard],
      pagination: { kind: "paged-list", closingScope: "full-yard" },
      censusLifetimeMs: documentedOverride(
        72 * 60 * 60 * 1_000,
        "URG full sweep spans 13 IIS tenants at 3.5s pacing.",
      ),
    });

    const urgRecording = buildTwoPageRecording("urgiis", [yard]);

    const urgAt48h = await Effect.runPromise(
      replayRecordedRun({
        definition: urgDef,
        recording: urgRecording,
        faults: [
          FaultScenario.FreshContainerEveryPage(),
          FaultScenario.ExpiredProgress({
            afterPageSeq: 0,
            advanceClockMs: 48 * 60 * 60 * 1_000,
          }),
        ],
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(urgAt48h.finalOutcome)).toBe(true);
    expect(urgAt48h.totalRestartsFromExpiry).toBe(0);

    const urgAt72h = await Effect.runPromise(
      replayRecordedRun({
        definition: urgDef,
        recording: urgRecording,
        faults: [
          FaultScenario.FreshContainerEveryPage(),
          FaultScenario.ExpiredProgress({
            afterPageSeq: 0,
            advanceClockMs: 72 * 60 * 60 * 1_000 + 1,
          }),
        ],
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(urgAt72h.finalOutcome)).toBe(true);
    expect(urgAt72h.totalRestartsFromExpiry).toBe(1);

    // 6e. Second expiry within the same attempt FAILS normally (never loops infinitely)
    const doubleExpired = await Effect.runPromise(
      replayRecordedRun({
        definition: defaultDef,
        recording,
        faults: [
          FaultScenario.FreshContainerEveryPage(),
          FaultScenario.ExpiredProgress({
            afterPageSeq: 0,
            advanceClockMs: ENGINE_LIMITS.censusLifetimeMs + 1,
            secondExpiryAfterPageSeq: 1,
          }),
        ],
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(doubleExpired.finalOutcome)).toBe(true);
    expect(doubleExpired.totalRestartsFromExpiry).toBe(1);

    // 6f. Spilled-to-R2 expired cursor unpacks cleanly, clears, and restarts once
    const store = createInMemoryPartStore();

    const expiredSpill = await Effect.runPromise(
      EngineProgress.packCursor(
        {
          version: 1,
          source: "calton",
          day: "2026-12-27",
          runId: "spilled-expired",
          startedAt: 1_000,
          lifetimeExpiresAt: 1_000 + ENGINE_LIMITS.censusLifetimeMs,
          restartsThisAttempt: 0,
          phase: "crawling",
          waiting: [],
          doneKeys: ["stale-page"],
          closingCandidates: [],
          counts: {
            raw: 99,
            accepted: 99,
            rejected: 0,
            duplicates: 0,
            pagesDone: 1,
            totalBytes: 500,
          },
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
        },
        store,
        { gzipThresholdBytes: 16, warnBytes: 32, softLimitBytes: 64 },
      ),
    );

    expect(expiredSpill.spilledToR2).toBe(true);

    const mockAdapter: TransportAdapter = {
      kind: "http",
      name: "mock",
      send: (req) =>
        Effect.succeed({
          status: 200,
          finalUrl: req.url,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            yardCode: yard.code,
            rows: [
              { vin: "1HGCM82633A999999", year: 2020, make: "HONDA", model: "CIVIC", row: "1" },
            ],
            nextUrl: null,
            claimedTotal: 1,
          }),
          bytes: 120,
        }),
    };

    const resumedSpilled = await Effect.runPromise(
      runEngineChunk({
        definition: defaultDef,
        day: "2026-12-27",
        runId: "spilled-expired",
        cursor: expiredSpill.envelope,
        partStore: store,
        transports: { adapters: new Map([["http", mockAdapter]]) },
        now: () => 1_000 + ENGINE_LIMITS.censusLifetimeMs + 10_000,
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(resumedSpilled)).toBe(true);
    expect(resumedSpilled.diagnostics.restartedFromExpiry).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(resumedSpilled)) {
      // Stale raw/accepted counts (99) were completely cleared on restart!
      expect(resumedSpilled.counts.accepted).toBe(1);
    }
  });

  test("7. FreshContainerEveryPage: exact parity with single-chunk run across every page boundary", async () => {
    const yard = makeYard("alpha");

    const def = buildTestSource({
      yards: [yard],
      pagination: { kind: "paged-list", closingScope: "full-yard" },
    });

    const recording = buildTwoPageRecording("northwest", [yard]);

    const singleChunk = await Effect.runPromise(replayRecordedRun({ definition: def, recording }));

    const freshEveryPage = await Effect.runPromise(
      replayRecordedRun({
        definition: def,
        recording,
        faults: [FaultScenario.FreshContainerEveryPage()],
      }),
    );

    expect(freshEveryPage.chunksExecuted).toBeGreaterThanOrEqual(4);
    expect(ChunkRunOutcome.$is("Complete")(singleChunk.finalOutcome)).toBe(true);
    expect(ChunkRunOutcome.$is("Complete")(freshEveryPage.finalOutcome)).toBe(true);

    if (
      ChunkRunOutcome.$is("Complete")(singleChunk.finalOutcome) &&
      ChunkRunOutcome.$is("Complete")(freshEveryPage.finalOutcome)
    ) {
      const parity = compareParity({
        source: "northwest",
        day: "2026-12-27",
        runId: "fresh-container-parity",
        legacy: {
          vehicles: singleChunk.vehicles.map((e) => e.vehicle),
          yardStatuses: yardStatusesFromOutcomes(singleChunk.finalOutcome.outcomes),
          counts: singleChunk.finalOutcome.counts,
        },
        engine: {
          vehicles: freshEveryPage.vehicles.map((e) => e.vehicle),
          yardStatuses: yardStatusesFromOutcomes(freshEveryPage.finalOutcome.outcomes),
          counts: freshEveryPage.finalOutcome.counts,
        },
      });

      expect(parity.exactMatch).toBe(true);
      expect(parity.diff.missingVehicles).toEqual([]);
      expect(parity.diff.extraVehicles).toEqual([]);
      expect(parity.diff.fieldMismatches).toEqual([]);
      expect(parity.diff.yardOutcomeMismatches).toEqual([]);
    }
  });

  test("8. ChangedSecondRead: 1 car moving rows passes & keeps closing row; excessive drift -> KeptYard / RetryLater", async () => {
    const yard = makeYard("alpha");

    const def = buildTestSource({
      yards: [yard],
      pagination: { kind: "paged-list", closingScope: "full-yard" },
    });

    const recording = buildTwoPageRecording("northwest", [yard]);

    // 1 car changes row from "1" -> "99" during closing read: within tolerance (1 <= 3), keeps closing value!
    const minorChange = await Effect.runPromise(
      replayRecordedRun({
        definition: def,
        recording,
        faults: [
          FaultScenario.ChangedSecondRead({
            yardCode: "alpha",
            transformBody: (bodyText) => bodyText.replace('"row":"1"', '"row":"99"'),
          }),
        ],
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(minorChange.finalOutcome)).toBe(true);
    const movedCar = minorChange.vehicles.find((e) => e.vehicle.vin === "1HGCM82633AA00000");
    expect(movedCar?.vehicle.row).toBe("99");

    // 5 cars dropped on closing read (5 > tolerance 3) -> KeptYard("second-read-drift") -> single yard RetryLater!
    const majorDrift = await Effect.runPromise(
      replayRecordedRun({
        definition: def,
        recording,
        faults: [
          FaultScenario.ChangedSecondRead({
            yardCode: "alpha",
            transformBody: (bodyText, url) =>
              url.endsWith("/page/2")
                ? JSON.stringify({
                    yardCode: "alpha",
                    rows: [],
                    nextUrl: null,
                    claimedTotal: 5,
                  })
                : bodyText,
          }),
        ],
      }),
    );

    expect(ChunkRunOutcome.$is("RetryLater")(majorDrift.finalOutcome)).toBe(true);
  });

  test("9. CachedEmptyPage: cf-cache-status HIT retries uncached and recovers; persistent cached empty NEVER marks cars gone", async () => {
    const yard = makeYard("alpha");

    const def = buildTestSource({
      yards: [yard],
      pagination: { kind: "paged-list", closingScope: "full-yard" },
    });

    const recording = buildTwoPageRecording("northwest", [yard]);

    const emptyBody = JSON.stringify({
      yardCode: "alpha",
      rows: [],
      nextUrl: null,
      claimedTotal: 0,
    });

    // Cached empty HIT that succeeds when engine retries with Cache-Control: no-cache
    const recoveredFromCache = await Effect.runPromise(
      replayRecordedRun({
        definition: def,
        recording,
        faults: [
          FaultScenario.CachedEmptyPage({
            atPageSeq: 0,
            cfCacheStatus: "HIT",
            ageSeconds: 45,
            emptyBody,
            persistOnUncachedRetry: false,
          }),
        ],
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(recoveredFromCache.finalOutcome)).toBe(true);
    expect(recoveredFromCache.cachedEmptyRetries).toBe(1);
    expect(recoveredFromCache.vehicles).toHaveLength(10);

    // Persistent Age > 0 cached empty page NEVER triggers drop-guard or marks cars gone -> RetryLater (KeptYard unreadable-opening)!
    const persistentCachedEmpty = await Effect.runPromise(
      replayRecordedRun({
        definition: def,
        recording,
        priorState: { priorCountsByYard: new Map([["alpha", 10]]) },
        faults: [
          FaultScenario.CachedEmptyPage({
            atPageSeq: 0,
            cfCacheStatus: null,
            ageSeconds: 180,
            emptyBody,
            persistOnUncachedRetry: true,
          }),
        ],
      }),
    );

    expect(persistentCachedEmpty.cachedEmptyRetries).toBe(1);
    expect(persistentCachedEmpty.cachedEmptyPreserved).toBe(1);
    expect(ChunkRunOutcome.$is("RetryLater")(persistentCachedEmpty.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("RetryLater")(persistentCachedEmpty.finalOutcome)) {
      const outcome = persistentCachedEmpty.finalOutcome.outcomes[0];
      expect(outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)).toBe(true);

      if (outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)) {
        expect(outcome.reason).toBe("unreadable-opening");
      }
    }
  });

  test("10. YardDropToZero: holds on day 1-2 with drop-guard progress and confirms ConfirmedClosedYard on day 3 (or day 2 for small yard)", async () => {
    const yard = makeYard("alpha");
    const sibling = makeYard("beta");

    const def = buildTestSource({
      yards: [yard, sibling],
      pagination: { kind: "paged-list", closingScope: "full-yard" },
    });

    const recording = buildTwoPageRecording("northwest", [yard, sibling], "2026-12-27");

    const emptyBody = JSON.stringify({
      yardCode: "alpha",
      rows: [],
      nextUrl: null,
      claimedTotal: 0,
    });

    // Large yard (prior = 120): Day 1 of 3 -> KeptYard("drop-guard-pending-confirmation")
    const day1 = await Effect.runPromise(
      replayRecordedRun({
        definition: def,
        recording,
        priorState: {
          priorCountsByYard: new Map([
            ["alpha", 120],
            ["beta", 10],
          ]),
        },
        faults: [FaultScenario.YardDropToZero({ yardCode: "alpha", emptyBody })],
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(day1.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(day1.finalOutcome)) {
      const alphaOutcome = day1.finalOutcome.outcomes.find(
        (o) => VerifiedYardOutcomes.$is("KeptYard")(o) && o.code === "alpha",
      );

      expect(alphaOutcome).toBeDefined();

      if (alphaOutcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(alphaOutcome)) {
        expect(alphaOutcome.reason).toBe("drop-guard-pending-confirmation");
        expect(alphaOutcome.dropGuardProgress).toEqual({
          flaggedDays: ["2026-12-27"],
          requiredDays: 3,
        });
      }
    }

    // Large yard (prior = 120): Day 3 of 3 within 7-day window -> ConfirmedClosedYard!
    const day3 = await Effect.runPromise(
      replayRecordedRun({
        definition: def,
        recording,
        priorState: {
          priorCountsByYard: new Map([
            ["alpha", 120],
            ["beta", 10],
          ]),
          dropGuardHistoryByYard: new Map([["alpha", ["2026-12-25", "2026-12-26"]]]),
        },
        faults: [FaultScenario.YardDropToZero({ yardCode: "alpha", emptyBody })],
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(day3.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(day3.finalOutcome)) {
      const alphaOutcome = day3.finalOutcome.outcomes.find(
        (o) => VerifiedYardOutcomes.$is("ConfirmedClosedYard")(o) && o.code === "alpha",
      );

      expect(alphaOutcome).toBeDefined();

      if (
        alphaOutcome !== undefined &&
        VerifiedYardOutcomes.$is("ConfirmedClosedYard")(alphaOutcome)
      ) {
        expect(alphaOutcome.requiredDays).toBe(3);
        expect(alphaOutcome.confirmedDays).toEqual(["2026-12-25", "2026-12-26", "2026-12-27"]);
      }
    }

    // Small yard (0 < prior = 25 < 50): Day 2 of 2 -> ConfirmedClosedYard!
    const smallDay2 = await Effect.runPromise(
      replayRecordedRun({
        definition: def,
        recording,
        priorState: {
          priorCountsByYard: new Map([
            ["alpha", 25],
            ["beta", 10],
          ]),
          dropGuardHistoryByYard: new Map([["alpha", ["2026-12-26"]]]),
        },
        faults: [FaultScenario.YardDropToZero({ yardCode: "alpha", emptyBody })],
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(smallDay2.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(smallDay2.finalOutcome)) {
      const alphaOutcome = smallDay2.finalOutcome.outcomes.find(
        (o) => VerifiedYardOutcomes.$is("ConfirmedClosedYard")(o) && o.code === "alpha",
      );

      expect(alphaOutcome).toBeDefined();

      if (
        alphaOutcome !== undefined &&
        VerifiedYardOutcomes.$is("ConfirmedClosedYard")(alphaOutcome)
      ) {
        expect(alphaOutcome.requiredDays).toBe(2);
      }
    }
  });
});
