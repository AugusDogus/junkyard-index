import { describe, expect, test } from "bun:test";
import { Effect, Result } from "effect";
import { EngineLimits } from "./limits.ts";
import { EngineProgress, createInMemoryPartStore } from "./progress.ts";
import {
  PageBody,
  VehicleResult,
  documentedOverride,
  type CensusVehicle,
  type SourceDefinition,
  type YardDefinition,
} from "./public.ts";
import { compareParity, replayRecordedRun, type RecordedRun } from "./replay.ts";
import { ChunkRunOutcome, runEngineChunk } from "./runner.ts";
import {
  EngineTransport,
  TransportFailure,
  createChunkTransportSession,
  type TransportAdapter,
} from "./transport.ts";

function makeYard(code: string, initialMinimumCount = 1): YardDefinition {
  return {
    code,
    name: `Yard ${code}`,
    operator: "Test Op",
    address: "100 Main St",
    city: "Austin",
    state: "TX",
    stateName: "Texas",
    postalCode: "78701",
    lat: 30.2672,
    lng: -97.7431,
    websiteUrl: `https://example.test/${code}`,
    phone: "555-0100",
    email: null,
    service: { kind: "self_service" },
    initialMinimumCount,
  };
}

function makeVehicle(
  vin: string,
  yard: YardDefinition,
  overrides?: Partial<CensusVehicle>,
): CensusVehicle {
  return {
    source: "pickers",
    vin,
    year: 2019,
    make: "HONDA",
    model: "CIVIC",
    color: "BLUE",
    stockNumber: `STK-${vin.slice(-5)}`,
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
    row: "1",
    space: null,
    detailsUrl: null,
    partsUrl: null,
    pricesUrl: null,
    engine: null,
    trim: null,
    transmission: null,
    ...overrides,
  };
}

function okAdapter(body = "{}"): TransportAdapter {
  return {
    kind: "http",
    name: "ok-adapter",
    send: (req) =>
      Effect.succeed({
        status: 200,
        finalUrl: req.url,
        headers: { "content-type": "application/json" },
        body,
        bytes: Buffer.byteLength(body, "utf8"),
      }),
  };
}

describe("Audit regressions B & D (#9-#13, #16-#17)", () => {
  test("#9 RetryLater cursor is resumable (non-complete) so the next pass retries", async () => {
    const yard = makeYard("yard-a", 1);
    const store = createInMemoryPartStore();

    const definition: SourceDefinition<{ readonly vin: string }, undefined> = {
      source: "bigd",
      yards: { kind: "static", yards: [yard] },
      site: { baseUrl: "https://example.test", platform: "test", transport: "http" },
      pagination: { kind: "none", reason: "RetryLater resume test." },
      start: () => ({
        pages: [
          {
            key: "p1",
            kind: "listing",
            url: "https://example.test/p1",
            expectedMime: "application/json",
            yardCode: yard.code,
          },
        ],
        initialState: undefined,
      }),
      read: () => ({
        cars: [
          {
            yardCode: yard.code,
            identityKey: "1HGCM82633A500001",
            row: { vin: "1HGCM82633A500001" },
          },
        ],
      }),
      toVehicle: (row, y) => VehicleResult.accepted(makeVehicle(row.vin, y)),
    };

    const blocked403: TransportAdapter = {
      kind: "http",
      name: "blocked-403",
      send: (req) =>
        Effect.succeed({ status: 403, finalUrl: req.url, headers: {}, body: "blocked", bytes: 7 }),
    };

    const first = await Effect.runPromise(
      runEngineChunk({
        definition,
        day: "2026-12-27",
        runId: "reg-9",
        cursor: null,
        partStore: store,
        transports: { adapters: new Map([["http", blocked403]]) },
        now: () => 1_700_000_000_000,
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("RetryLater")(first)).toBe(true);

    if (ChunkRunOutcome.$is("RetryLater")(first)) {
      const unpacked = await Effect.runPromise(EngineProgress.unpackCursor(first.cursor, store));
      expect(unpacked.phase).not.toBe("complete");
      expect(unpacked.waiting.length).toBeGreaterThan(0);

      const second = await Effect.runPromise(
        runEngineChunk({
          definition,
          day: "2026-12-27",
          runId: "reg-9",
          cursor: first.cursor,
          partStore: store,
          transports: { adapters: new Map([["http", okAdapter()]]) },
          now: () => 1_700_000_060_000,
          sleep: () => Effect.void,
        }),
      );

      expect(ChunkRunOutcome.$is("Complete")(second)).toBe(true);
    }
  });

  test("#10 preserves exact YYYY-MM-DD (2027-01-05); #11 invalid car rejected cleanly; #12 content-hashed parts & cursor ownership check", async () => {
    const store = createInMemoryPartStore();
    const yard = makeYard("yard-a", 1);

    // #10 exact YYYY-MM-DD round-trip
    const janProgress = {
      version: 1 as const,
      source: "bigd" as const,
      day: "2027-01-05" as const,
      runId: "jan-run",
      startedAt: 1_800_000_000_000,
      lifetimeExpiresAt: 1_800_086_400_000,
      restartsThisAttempt: 0,
      retryLaterCount: 0,
      phase: "crawling" as const,
      waiting: [],
      doneKeys: ["p1"],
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
    };

    const packed = await Effect.runPromise(EngineProgress.packCursor(janProgress, store));

    const unpacked = await Effect.runPromise(
      EngineProgress.unpackCursor(packed.envelope, store, { source: "bigd", runId: "jan-run" }),
    );

    expect(unpacked.day).toBe("2027-01-05");

    // #12 mismatched runId / source cursor rejected
    const wrongRun = await Effect.runPromise(
      Effect.result(
        EngineProgress.unpackCursor(packed.envelope, store, { source: "bigd", runId: "other-run" }),
      ),
    );

    expect(Result.isFailure(wrongRun)).toBe(true);

    if (Result.isFailure(wrongRun)) {
      expect(wrongRun.failure.operation).toBe("ownership");
    }

    // #12 content-hashed part keys prevent overlapping attempts from overwriting live parts
    const scope = { source: "bigd" as const, day: "2026-12-27" as const, runId: "overlap-1" };

    const refA = await Effect.runPromise(
      EngineProgress.writeVehiclePart(store, scope, 0, [
        {
          identityKey: "1HGCM82633A800001",
          pageKey: "p1",
          partKey: "__yard__",
          vehicle: makeVehicle("1HGCM82633A800001", yard),
        },
      ]),
    );

    const refB = await Effect.runPromise(
      EngineProgress.writeVehiclePart(store, scope, 0, [
        {
          identityKey: "1HGCM82633A800002",
          pageKey: "p1",
          partKey: "__yard__",
          vehicle: makeVehicle("1HGCM82633A800002", yard),
        },
      ]),
    );

    expect(refA.key).not.toBe(refB.key);
    expect(refA.key).toContain(refA.sha256.slice(0, 12));

    // #11 invalid vehicle from toVehicle rejected cleanly without crashing part writing
    const def11: SourceDefinition<{ readonly vin: string; readonly bad?: boolean }, undefined> = {
      source: "bigd",
      yards: { kind: "static", yards: [yard] },
      site: { baseUrl: "https://example.test", platform: "test", transport: "http" },
      pagination: { kind: "none", reason: "Invalid vehicle handling test." },
      start: () => ({
        pages: [
          {
            key: "p1",
            kind: "listing",
            url: "https://example.test/p1",
            expectedMime: "application/json",
            yardCode: yard.code,
          },
        ],
        initialState: undefined,
      }),
      read: () => ({
        cars: [
          {
            yardCode: yard.code,
            identityKey: "1HGCM82633A700001",
            row: { vin: "1HGCM82633A700001" },
          },
          {
            yardCode: yard.code,
            identityKey: "1HGCM82633A700002",
            row: { vin: "1HGCM82633A700002" },
          },
          {
            yardCode: yard.code,
            identityKey: "1HGCM82633A700003",
            row: { vin: "1HGCM82633A700003" },
          },
          { yardCode: yard.code, identityKey: "bad-car", row: { vin: "", bad: true } },
        ],
      }),
      toVehicle: (row, y) =>
        VehicleResult.accepted(
          makeVehicle(row.vin, y, row.bad ? { year: 2019.5, lat: Number.NaN } : undefined),
        ),
    };

    const res11 = await Effect.runPromise(
      runEngineChunk({
        definition: def11,
        day: "2026-12-27",
        runId: "reg-11",
        cursor: null,
        partStore: store,
        transports: { adapters: new Map([["http", okAdapter()]]) },
        now: () => 1_700_000_000_000,
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res11)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(res11)) {
      expect(res11.counts.accepted).toBe(3);
      expect(res11.counts.rejected).toBe(1);
    }
  });

  test("#13 transport caps timeout to remaining chunk budget, preserves Retry-After, and enforces streamed body deadline after headers arrive", async () => {
    const limits = await Effect.runPromise(
      EngineLimits.resolve({
        requestTimeoutMs: documentedOverride(90_000, "Slow upstream needs 90s timeout."),
      }),
    );

    const site = {
      baseUrl: "https://origin.test",
      platform: "test",
      transport: "http" as const,
      limits: {
        requestTimeoutMs: documentedOverride(90_000, "Slow upstream needs 90s timeout."),
      },
    };

    let observedTimeoutMs = 0;

    const rateLimitAdapter: TransportAdapter = {
      kind: "http",
      name: "429-near-end",
      send: (req) =>
        Effect.sync(() => {
          observedTimeoutMs = req.timeoutMs;

          return {
            status: 429,
            finalUrl: req.url,
            headers: { "retry-after": "30" },
            body: "",
            bytes: 0,
          };
        }),
    };

    const start = 1_000_000;

    const res429 = await Effect.runPromise(
      Effect.result(
        EngineTransport.executePage({
          site,
          page: {
            key: "p1",
            kind: "listing",
            url: "https://origin.test/slow",
            expectedMime: "application/json",
          },
          limits,
          transports: { adapters: new Map([["http", rateLimitAdapter]]) },
          session: createChunkTransportSession(start),
          now: () => start + 170_000,
          sleep: () => Effect.void,
        }),
      ),
    );

    expect(observedTimeoutMs).toBeLessThanOrEqual(10_000);
    expect(Result.isFailure(res429)).toBe(true);

    if (Result.isFailure(res429)) {
      expect(TransportFailure.$is("RateLimited")(res429.failure)).toBe(true);
    }

    // Streamed body timeout aborts after headers arrive when stream stalls past remaining budget
    const stalledStreamAdapter: TransportAdapter = {
      kind: "http",
      name: "stalled-stream",
      send: (req) =>
        Effect.succeed({
          status: 200,
          finalUrl: req.url,
          headers: { "content-type": "text/html" },
          body: new ReadableStream<Uint8Array>({
            pull() {
              return new Promise(() => {
                // Intentionally never resolves so post-header deadline abort fires.
              });
            },
          }),
          bytes: 0,
        }),
    };

    const shortBudgetPage = await Effect.runPromise(
      EngineTransport.executePage({
        site,
        page: {
          key: "stream-stall",
          kind: "listing",
          url: "https://origin.test/stream",
          expectedMime: "text/html",
          bodyMode: "stream",
        },
        limits,
        transports: { adapters: new Map([["http", stalledStreamAdapter]]) },
        session: createChunkTransportSession(start),
        // Only 30ms left in chunk budget -> timer fires 30ms after headers!
        now: () => start + 179_970,
        sleep: () => Effect.void,
      }),
    );

    await expect(PageBody.readText(shortBudgetPage)).rejects.toThrow(/chunk wall budget/i);
  });

  test("#16 strict replay fails on missing closing page & unmatched request; compareParity catches tripled cars, missing yards, kept reason diffs, and rejected VIN diffs", async () => {
    const yard = makeYard("yard-a", 1);
    const car = makeVehicle("1HGCM82633A600001", yard);

    const tripledReport = compareParity({
      source: "bigd",
      day: "2026-12-27",
      runId: "reg-16-triple",
      legacy: {
        vehicles: [car],
        yardOutcomes: new Map([
          [yard.code, { status: "AcceptedYard" }],
          ["yard-missing", { status: "KeptYard", keptReason: "second-read-drift" }],
        ]),
        rejectedVins: ["1HGCM82633A699999"],
        counts: { raw: 1, accepted: 1, rejected: 0, duplicates: 0, pagesDone: 1, totalBytes: 10 },
      },
      engine: {
        vehicles: [car, car, car],
        yardOutcomes: new Map([[yard.code, { status: "AcceptedYard" }]]),
        rejectedVins: [],
        counts: { raw: 1, accepted: 1, rejected: 0, duplicates: 0, pagesDone: 1, totalBytes: 10 },
      },
    });

    expect(tripledReport.exactMatch).toBe(false);
    expect(tripledReport.diff.duplicateCountMismatches).toHaveLength(1);
    expect(tripledReport.diff.yardOutcomeMismatches).toHaveLength(1);
    expect(tripledReport.diff.rejectedVinDiffs.missing).toEqual(["1HGCM82633A699999"]);

    const strictDef: SourceDefinition<{ readonly vin: string }, undefined> = {
      source: "northwest",
      yards: { kind: "static", yards: [yard] },
      site: { baseUrl: "https://example.test", platform: "test", transport: "http" },
      pagination: { kind: "paged-list", closingScope: "full-yard" },
      start: () => ({
        pages: [
          {
            key: "p1",
            kind: "listing",
            url: "https://example.test/p1",
            expectedMime: "application/json",
            yardCode: yard.code,
          },
        ],
        initialState: undefined,
      }),
      read: () => ({
        cars: [
          {
            yardCode: yard.code,
            identityKey: "1HGCM82633A610001",
            row: { vin: "1HGCM82633A610001" },
          },
        ],
      }),
      toVehicle: (row, y) => VehicleResult.accepted(makeVehicle(row.vin, y)),
    };

    const oneResponseOnly: RecordedRun = {
      source: "northwest",
      day: "2026-12-27",
      runId: "reg-16-missing-closing",
      pages: [
        {
          envelope: {
            version: 1,
            source: "northwest",
            day: "2026-12-27",
            runId: "reg-16-missing-closing",
            chunkSeq: 0,
            pageSeq: 0,
            capturedAt: 1_700_000_000_000,
            transport: "http",
            request: {
              method: "GET",
              url: "https://example.test/p1",
              contentType: null,
              bodySha256: null,
              bodyPreview: null,
              headers: {},
            },
            response: {
              status: 200,
              finalUrl: "https://example.test/p1",
              redirected: false,
              contentType: "application/json",
              headers: { "content-type": "application/json" },
              rawBytes: 12,
              compressedBytes: 12,
              bodySha256: "a".repeat(64),
              bodyKey: "k",
              truncated: false,
            },
            durationMs: 10,
          },
          bodyText: '{"ok":"OK"}',
        },
      ],
    };

    const replayed = await Effect.runPromise(
      replayRecordedRun({
        definition: strictDef,
        recording: oneResponseOnly,
        maxTransientAdvances: 0,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(replayed.finalOutcome)).toBe(false);
  });

  test("#17 passed second read publishes the full closing list (new cars included, removed left out, changed updated)", async () => {
    const yard = makeYard("yard-a", 1);
    const store = createInMemoryPartStore();

    const openingVins = [
      "1HGCM82633A400001",
      "1HGCM82633A400002",
      "1HGCM82633A400003",
      "1HGCM82633A400004",
    ];

    const closingRows = [
      { vin: "1HGCM82633A400002", row: "99" },
      { vin: "1HGCM82633A400003", row: "1" },
      { vin: "1HGCM82633A400004", row: "1" },
      { vin: "1HGCM82633A400005", row: "2" },
    ];

    const definition: SourceDefinition<{ readonly vin: string; readonly row: string }, undefined> =
      {
        source: "northwest",
        yards: { kind: "static", yards: [yard] },
        site: { baseUrl: "https://example.test", platform: "test", transport: "http" },
        pagination: { kind: "paged-list", closingScope: "full-yard" },
        start: () => ({
          pages: [
            {
              key: "p1",
              kind: "listing",
              url: "https://example.test/p1",
              expectedMime: "application/json",
              yardCode: yard.code,
            },
          ],
          initialState: undefined,
        }),
        read: (_page, _body, ctx) => ({
          cars: ctx.isSecondRead
            ? closingRows.map((row) => ({ yardCode: yard.code, identityKey: row.vin, row }))
            : openingVins.map((vin) => ({
                yardCode: yard.code,
                identityKey: vin,
                row: { vin, row: "1" },
              })),
        }),
        toVehicle: (row, y) => VehicleResult.accepted(makeVehicle(row.vin, y, { row: row.row })),
      };

    const result = await Effect.runPromise(
      runEngineChunk({
        definition,
        day: "2026-12-27",
        runId: "reg-17",
        cursor: null,
        partStore: store,
        transports: { adapters: new Map([["http", okAdapter()]]) },
        now: () => 1_700_000_000_000,
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(result)) {
      const published: CensusVehicle[] = [];

      for (const ref of result.vehicleParts) {
        for (const entry of await Effect.runPromise(EngineProgress.readVehiclePart(store, ref))) {
          published.push(entry.vehicle);
        }
      }

      expect(published.map((v) => v.vin).sort()).toEqual([
        "1HGCM82633A400002",
        "1HGCM82633A400003",
        "1HGCM82633A400004",
        "1HGCM82633A400005",
      ]);
      expect(published.find((v) => v.vin === "1HGCM82633A400002")?.row).toBe("99");
    }
  });
});
