import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";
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
import { FaultScenario, replayWithFaults } from "./replay-faults.test-support.ts";
import {
  compareParity,
  yardSummariesFromOutcomes,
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
        headers: { "content-type": "application/json" },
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
  readonly maxBodyBytes?: { readonly value: number; readonly reason: string } | undefined;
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
        options.censusLifetimeMs !== undefined || options.maxBodyBytes !== undefined
          ? {
              censusLifetimeMs: options.censusLifetimeMs,
              maxBodyBytes: options.maxBodyBytes,
            }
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
    read: async (_page, body) => {
      const parsed = decodePayload(await PageBody.readText(body));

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

/**
 * Builds a strict recording with BOTH opening and closing responses (plus
 * optional extra pass copies for restart/retry replays).
 */
function buildStrictRecording(
  source: IngestionSource,
  yards: readonly YardDefinition[],
  copiesPerUrl = 2,
  day: IngestionDay = "2026-12-27",
  runId = "run-replay",
): RecordedRun {
  const pages: RecordedPageEntry[] = [];
  let seq = 0;

  for (let copy = 0; copy < copiesPerUrl; copy += 1) {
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
  }

  return { source, day, runId, pages };
}

describe("Strict offline replay, failure replays, and list-based parity", () => {
  test("Timeout, 403 Refusal, 429 RateLimited (advancing Defer), 5xx, and TruncatedBody", async () => {
    const yardA = makeYard("alpha");
    const yardB = makeYard("beta");

    const multiDef = buildTestSource({
      yards: [yardA, yardB],
      pagination: { kind: "paged-list", closingScope: "full-yard" },
    });

    // 1. Transient timeout recovers via solo-origin retry
    const timeoutOk = await Effect.runPromise(
      replayWithFaults({
        definition: multiDef,
        recording: buildStrictRecording("northwest", [yardA, yardB], 2),
        faults: [FaultScenario.Timeout({ atPageSeq: 0, repeatCount: 1 })],
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(timeoutOk.finalOutcome)).toBe(true);
    expect(timeoutOk.vehicles).toHaveLength(20);

    // Persistent timeout on alpha isolates alpha while beta publishes
    const timeoutIso = await Effect.runPromise(
      replayWithFaults({
        definition: multiDef,
        recording: buildStrictRecording("northwest", [yardA, yardB], 2),
        faults: [FaultScenario.Timeout({ atPageSeq: 0, repeatCount: 5 })],
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(timeoutIso.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(timeoutIso.finalOutcome)) {
      const summaries = yardSummariesFromOutcomes(timeoutIso.finalOutcome.outcomes);
      expect(summaries.get("alpha")?.status).toBe("KeptYard");
      expect(summaries.get("beta")?.status).toBe("AcceptedYard");
    }

    // 2. HTTP 403 single-yard -> RetryLater, then advances to Complete when upstream clears!
    const singleDef = buildTestSource({
      yards: [yardA],
      pagination: { kind: "paged-list", closingScope: "full-yard" },
    });

    const recovered403 = await Effect.runPromise(
      replayWithFaults({
        definition: singleDef,
        recording: buildStrictRecording("northwest", [yardA], 4),
        faults: [FaultScenario.HttpStatus({ atPageSeq: 0, status: 403, repeatCount: 1 })],
        maxTransientAdvances: 2,
      }),
    );

    expect(recovered403.retryLaterCount).toBe(1);
    expect(ChunkRunOutcome.$is("Complete")(recovered403.finalOutcome)).toBe(true);

    // 3. HTTP 429 on shared-origin -> Defer (15 min cap), then advances to Complete!
    const sharedDef = buildTestSource({
      yards: [yardA],
      pagination: { kind: "paged-list", closingScope: "full-yard" },
      sharedOriginGroup: "urg-shared-alb",
    });

    const deferred429 = await Effect.runPromise(
      replayWithFaults({
        definition: sharedDef,
        recording: buildStrictRecording("northwest", [yardA], 3),
        faults: [
          FaultScenario.HttpStatus({
            atPageSeq: 0,
            status: 429,
            retryAfter: "3600",
            repeatCount: 1,
          }),
        ],
        maxTransientAdvances: 2,
      }),
    );

    expect(deferred429.deferCount).toBe(1);
    expect(ChunkRunOutcome.$is("Complete")(deferred429.finalOutcome)).toBe(true);

    // 4. Transient 503 retries in place; 5. Truncated oversized body isolates yard
    const recovered503 = await Effect.runPromise(
      replayWithFaults({
        definition: singleDef,
        recording: buildStrictRecording("northwest", [yardA], 2),
        faults: [FaultScenario.HttpStatus({ atPageSeq: 0, status: 503, repeatCount: 1 })],
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(recovered503.finalOutcome)).toBe(true);

    const cappedDef = buildTestSource({
      yards: [yardA],
      pagination: { kind: "paged-list", closingScope: "full-yard" },
      maxBodyBytes: documentedOverride(256 * 1024, "Test 256 KiB cap for truncation replay."),
    });

    const truncated = await Effect.runPromise(
      replayWithFaults({
        definition: cappedDef,
        recording: buildStrictRecording("northwest", [yardA], 2),
        faults: [FaultScenario.TruncatedBody({ atPageSeq: 0, truncateAtBytes: 300 * 1024 })],
        maxTransientAdvances: 0,
      }),
    );

    expect(ChunkRunOutcome.$is("RetryLater")(truncated.finalOutcome)).toBe(true);
  });

  test("Expired-progress audit scenarios (24h default / 72h URG): 1st expiry restarts cleanly, 2nd fails normally", async () => {
    const yard = makeYard("calton-yard");

    const defaultDef = buildTestSource({
      source: "calton",
      yards: [yard],
      pagination: { kind: "paged-list", closingScope: "full-yard" },
    });

    // 23h59m59s does NOT expire under 24h default
    const safe23h = await Effect.runPromise(
      replayWithFaults({
        definition: defaultDef,
        recording: buildStrictRecording("calton", [yard], 3),
        faults: [
          FaultScenario.FreshContainerEveryPage(),
          FaultScenario.ExpiredProgress({
            afterChunkIdx: 1,
            advanceClockMs: 24 * 60 * 60 * 1_000 - 10_000,
          }),
        ],
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(safe23h.finalOutcome)).toBe(true);
    expect(safe23h.totalRestartsFromExpiry).toBe(0);

    // 24h+1ms clears cleanly and restarts ONCE without burning a failed attempt
    const restarted24h = await Effect.runPromise(
      replayWithFaults({
        definition: defaultDef,
        recording: buildStrictRecording("calton", [yard], 4),
        faults: [
          FaultScenario.FreshContainerEveryPage(),
          FaultScenario.ExpiredProgress({
            afterChunkIdx: 1,
            advanceClockMs: ENGINE_LIMITS.censusLifetimeMs + 1,
          }),
        ],
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(restarted24h.finalOutcome)).toBe(true);
    expect(restarted24h.totalRestartsFromExpiry).toBe(1);
    expect(restarted24h.vehicles).toHaveLength(10);

    // URG 72h documented override survives 48h and restarts cleanly at 72h+1ms
    const urgDef = buildTestSource({
      source: "urgiis",
      yards: [yard],
      pagination: { kind: "paged-list", closingScope: "full-yard" },
      censusLifetimeMs: documentedOverride(
        72 * 60 * 60 * 1_000,
        "URG full sweep spans 13 IIS tenants at 3.5s spacing.",
      ),
    });

    const urgAt48h = await Effect.runPromise(
      replayWithFaults({
        definition: urgDef,
        recording: buildStrictRecording("urgiis", [yard], 3),
        faults: [
          FaultScenario.FreshContainerEveryPage(),
          FaultScenario.ExpiredProgress({
            afterChunkIdx: 1,
            advanceClockMs: 48 * 60 * 60 * 1_000,
          }),
        ],
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(urgAt48h.finalOutcome)).toBe(true);
    expect(urgAt48h.totalRestartsFromExpiry).toBe(0);

    // 2nd expiry in the same attempt FAILS normally
    const doubleExpired = await Effect.runPromise(
      replayWithFaults({
        definition: defaultDef,
        recording: buildStrictRecording("calton", [yard], 4),
        faults: [
          FaultScenario.FreshContainerEveryPage(),
          FaultScenario.ExpiredProgress({
            afterChunkIdx: 1,
            advanceClockMs: ENGINE_LIMITS.censusLifetimeMs + 1,
            secondExpiryAfterChunkIdx: 2,
          }),
        ],
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(doubleExpired.finalOutcome)).toBe(true);
    expect(doubleExpired.totalRestartsFromExpiry).toBe(1);

    // Spilled-to-R2 expired cursor unpacks, clears stale counts, and restarts once cleanly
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
          retryLaterCount: 0,
          phase: "crawling",
          waiting: [],
          doneKeys: ["stale-page"],
          pageAttempts: {},
          closingCandidates: [],
          closingFailedPageKeys: [],
          counts: {
            raw: 99,
            accepted: 99,
            rejected: 0,
            duplicates: 0,
            pagesDone: 1,
            totalBytes: 500,
          },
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
        },
        store,
        { warnBytes: 32, softLimitBytes: 64 },
      ),
    );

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
      expect(resumedSpilled.counts.accepted).toBe(1);
    }
  });

  test("FreshContainerEveryPage parity, ChangedSecondRead (1-car move vs drift), and CachedEmptyPage", async () => {
    const yard = makeYard("alpha");

    const def = buildTestSource({
      yards: [yard],
      pagination: { kind: "paged-list", closingScope: "full-yard" },
    });

    const single = await Effect.runPromise(
      replayWithFaults({
        definition: def,
        recording: buildStrictRecording("northwest", [yard], 2),
      }),
    );

    const freshEveryPage = await Effect.runPromise(
      replayWithFaults({
        definition: def,
        recording: buildStrictRecording("northwest", [yard], 2),
        faults: [FaultScenario.FreshContainerEveryPage()],
      }),
    );

    expect(freshEveryPage.chunksExecuted).toBeGreaterThanOrEqual(4);
    expect(ChunkRunOutcome.$is("Complete")(single.finalOutcome)).toBe(true);
    expect(ChunkRunOutcome.$is("Complete")(freshEveryPage.finalOutcome)).toBe(true);

    if (
      ChunkRunOutcome.$is("Complete")(single.finalOutcome) &&
      ChunkRunOutcome.$is("Complete")(freshEveryPage.finalOutcome)
    ) {
      const parity = compareParity({
        source: "northwest",
        day: "2026-12-27",
        runId: "fresh-parity",
        legacy: {
          vehicles: single.vehicles.map((e) => e.vehicle),
          yardOutcomes: yardSummariesFromOutcomes(single.finalOutcome.outcomes),
          counts: single.finalOutcome.counts,
        },
        engine: {
          vehicles: freshEveryPage.vehicles.map((e) => e.vehicle),
          yardOutcomes: yardSummariesFromOutcomes(freshEveryPage.finalOutcome.outcomes),
          counts: freshEveryPage.finalOutcome.counts,
        },
      });

      expect(parity.exactMatch).toBe(true);
    }

    // 1 car changes row during closing -> passes & publishes closing row "99"
    const minorChange = await Effect.runPromise(
      replayWithFaults({
        definition: def,
        recording: buildStrictRecording("northwest", [yard], 2),
        faults: [
          FaultScenario.ChangedSecondRead({
            urlContains: "/alpha/page/1",
            transformBody: (bodyText) => bodyText.replace('"row":"1"', '"row":"99"'),
          }),
        ],
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(minorChange.finalOutcome)).toBe(true);
    expect(
      minorChange.vehicles.find((e) => e.vehicle.vin === "1HGCM82633AA00000")?.vehicle.row,
    ).toBe("99");

    // 5 cars dropped on closing -> KeptYard("second-read-drift") -> single-yard RetryLater
    const majorDrift = await Effect.runPromise(
      replayWithFaults({
        definition: def,
        recording: buildStrictRecording("northwest", [yard], 2),
        faults: [
          FaultScenario.ChangedSecondRead({
            urlContains: "/alpha/page/2",
            transformBody: () =>
              JSON.stringify({ yardCode: "alpha", rows: [], nextUrl: null, claimedTotal: 5 }),
          }),
        ],
        maxTransientAdvances: 0,
      }),
    );

    expect(ChunkRunOutcome.$is("RetryLater")(majorDrift.finalOutcome)).toBe(true);

    // Cached empty HIT retries uncached & recovers; persistent Age > 0 never marks cars gone
    const emptyBody = JSON.stringify({
      yardCode: "alpha",
      rows: [],
      nextUrl: null,
      claimedTotal: 0,
    });

    const recoveredCache = await Effect.runPromise(
      replayWithFaults({
        definition: def,
        recording: buildStrictRecording("northwest", [yard], 2),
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

    expect(ChunkRunOutcome.$is("Complete")(recoveredCache.finalOutcome)).toBe(true);
    expect(recoveredCache.cachedEmptyRetries).toBe(1);

    const persistentCache = await Effect.runPromise(
      replayWithFaults({
        definition: def,
        recording: buildStrictRecording("northwest", [yard], 2),
        faults: [
          FaultScenario.CachedEmptyPage({
            atPageSeq: 0,
            cfCacheStatus: null,
            ageSeconds: 180,
            emptyBody,
            persistOnUncachedRetry: true,
          }),
        ],
        maxTransientAdvances: 0,
      }),
    );

    expect(persistentCache.cachedEmptyPreserved).toBe(1);
    expect(ChunkRunOutcome.$is("RetryLater")(persistentCache.finalOutcome)).toBe(true);
  });
});
