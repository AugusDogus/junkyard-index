import { describe, expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import { Effect, Result, Schema } from "effect";
import { JOLIET_SOURCE } from "../sources/joliet.ts";
import { PIPES_SOURCE } from "../sources/pipes.ts";
import {
  createInMemoryPartStore,
  recordedRunFromBundles,
  replayRecordedRun,
  type RecordedPageEntry,
  type RecordedPageHeader,
  type RecordedRun,
} from "../testing/replay.ts";
import { VerifiedYardOutcomes } from "./brand.ts";
import { ENGINE_LIMITS, EngineLimits } from "./limits.ts";
import { EngineProgress, type EngineCursorEnvelope } from "./progress.ts";
import {
  PageBody,
  VehicleResult,
  documentedOverride,
  type CensusVehicle,
  type IngestionDay,
  type PageRequest,
  type SourceDefinition,
  type YardDefinition,
} from "./public.ts";
import { ChunkRunOutcome, runEngineChunk } from "./runner.ts";
import {
  EngineTransport,
  TransportFailure,
  createChunkTransportSession,
  createHttpTransportAdapter,
  type TransportAdapter,
} from "./transport.ts";

const DAY: IngestionDay = "2027-01-05";

const YARD: YardDefinition = {
  code: "yard-1",
  name: "Yard One",
  operator: "Op",
  address: "1 Main",
  city: "Austin",
  state: "TX",
  stateName: "Texas",
  postalCode: "78701",
  lat: 30.26,
  lng: -97.74,
  websiteUrl: "https://yard.example",
  phone: "512-555-0100",
  email: null,
  service: { kind: "self_service" },
  initialMinimumCount: 1,
};

function makeVehicle(vin: string, overrides?: Partial<CensusVehicle>): CensusVehicle {
  return {
    source: "calton",
    vin,
    year: 2018,
    make: "Honda",
    model: "Civic",
    color: "Blue",
    stockNumber: "STK-1",
    imageUrl: null,
    availableDate: DAY,
    locationCode: YARD.code,
    locationName: YARD.name,
    locationCity: YARD.city,
    state: YARD.stateName,
    stateAbbr: YARD.state,
    lat: 30.26,
    lng: -97.74,
    section: null,
    row: "1",
    space: null,
    detailsUrl: YARD.websiteUrl,
    partsUrl: null,
    pricesUrl: null,
    engine: null,
    trim: null,
    transmission: null,
    ...overrides,
  };
}

const SimplePayloadSchema = Schema.fromJsonString(
  Schema.Struct({
    cars: Schema.optionalKey(
      Schema.Array(Schema.Struct({ vin: Schema.String, stock: Schema.optionalKey(Schema.String) })),
    ),
    claimedTotal: Schema.optionalKey(Schema.Int),
  }),
);

const decodeSimplePayload = Schema.decodeUnknownSync(SimplePayloadSchema);

function makeSimpleSource(
  overrides?: Partial<
    SourceDefinition<{ readonly vin: string; readonly stock?: string | undefined }, undefined>
  >,
): SourceDefinition<{ readonly vin: string; readonly stock?: string | undefined }, undefined> {
  return {
    source: "calton",
    yards: { kind: "static", yards: [YARD] },
    site: {
      baseUrl: "https://yard.example",
      platform: "test",
      transport: "http",
      limits: { spacingMs: documentedOverride(0, "Unit test runs without network spacing.") },
    },
    start: () => ({
      pages: [
        {
          key: "p1",
          kind: "listing",
          url: "https://yard.example/list",
          expectedMime: "application/json",
          yardCode: YARD.code,
        },
      ],
      initialState: undefined,
    }),
    read: (_page, body) => {
      const parsed = decodeSimplePayload(PageBody.readText(body));

      const cars = (parsed.cars ?? []).map((row, idx) => ({
        yardCode: YARD.code,
        identityKey: row.stock ?? `id-${idx}`,
        row,
      }));

      return {
        cars,
        claimedTotal:
          parsed.claimedTotal !== undefined
            ? { scope: "yard" as const, count: parsed.claimedTotal }
            : undefined,
      };
    },
    toVehicle: (row, yard) =>
      VehicleResult.accepted(
        makeVehicle(row.vin, { locationCode: yard.code, stockNumber: row.stock ?? "STK-1" }),
      ),
    ...overrides,
  };
}

function encodeRecFrame(header: RecordedPageHeader, bodyText: string): Uint8Array {
  const hBytes = new TextEncoder().encode(JSON.stringify(header));
  const bBytes = new Uint8Array(gzipSync(new TextEncoder().encode(bodyText)));
  const out = new Uint8Array(4 + hBytes.byteLength + 4 + bBytes.byteLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, hBytes.byteLength, false);
  out.set(hBytes, 4);
  view.setUint32(4 + hBytes.byteLength, bBytes.byteLength, false);
  out.set(bBytes, 8 + hBytes.byteLength);

  return out;
}

describe("engine core mechanics", () => {
  test("transport strips sensitive headers on allowed cross-host redirect, blocks disallowed redirect, captures all Set-Cookie headers, and enforces unresponsive adapter deadline", async () => {
    const seenHeaders: Record<string, string>[] = [];

    const fetchImpl = async (input: string | URL, init?: RequestInit) => {
      const url = input instanceof URL ? input.href : input;
      const hdrs = Object.fromEntries(new Headers(init?.headers).entries());
      seenHeaders.push(hdrs);

      if (url === "https://yard.example/boot") {
        const headers = new Headers({ "content-type": "text/html" });
        headers.append("set-cookie", "a=1; Path=/");
        headers.append("set-cookie", "b=2; Path=/");

        return new Response("ok", { status: 200, headers });
      }

      if (url === "https://yard.example/redirect") {
        return new Response(null, {
          status: 302,
          headers: { location: "https://other.example/final" },
        });
      }

      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    };

    const http = createHttpTransportAdapter(fetchImpl);

    const limits = await Effect.runPromise(
      EngineLimits.resolve({
        spacingMs: documentedOverride(0, "Test without pacing delay."),
      }),
    );

    const session = createChunkTransportSession(1_000);

    const site = {
      baseUrl: "https://yard.example",
      platform: "test",
      transport: "http" as const,
      sessionBootstrap: { url: "https://yard.example/boot", acceptStatuses: [200] },
    };

    // Disallowed cross-host redirect fails.
    const blockedPage: PageRequest = {
      key: "r1",
      kind: "listing",
      url: "https://yard.example/redirect",
      expectedMime: "application/json",
    };

    const blocked = await Effect.runPromise(
      Effect.result(
        EngineTransport.executePage({
          site,
          page: blockedPage,
          limits,
          transports: { adapters: new Map([["http", http]]) },
          session,
          now: () => 1_000,
          sleep: () => Effect.void,
        }),
      ),
    );

    expect(Result.isFailure(blocked)).toBe(true);
    // Both Set-Cookie values captured on bootstrap and sent to origin.
    expect(seenHeaders[1]?.cookie).toContain("a=1");
    expect(seenHeaders[1]?.cookie).toContain("b=2");

    // Allowed cross-host redirect succeeds and strips authorization / x-api-key / cookie.
    const allowed = await Effect.runPromise(
      EngineTransport.executePage({
        site,
        page: {
          ...blockedPage,
          allowCrossHostRedirect: true,
          extraHeaders: { authorization: "Bearer secret", "x-api-key": "k1" },
        },
        limits,
        transports: { adapters: new Map([["http", http]]) },
        session,
        now: () => 1_000,
        sleep: () => Effect.void,
      }),
    );

    expect(allowed.finalUrl).toBe("https://other.example/final");
    const lastHeaders = seenHeaders[seenHeaders.length - 1];
    expect(lastHeaders?.authorization).toBeUndefined();
    expect(lastHeaders?.["x-api-key"]).toBeUndefined();
    expect(lastHeaders?.cookie).toBeUndefined();

    // Unresponsive adapter that ignores AbortSignal is timed out by the engine deadline.
    const hangingAdapter: TransportAdapter = {
      kind: "http",
      name: "hanging",
      send: () => Effect.never,
    };

    const hung = await Effect.runPromise(
      Effect.result(
        EngineTransport.executePage({
          site: { baseUrl: "https://yard.example", platform: "test", transport: "http" },
          page: {
            key: "h1",
            kind: "listing",
            url: "https://yard.example/hang",
            expectedMime: "application/json",
          },
          limits: { ...limits, requestTimeoutMs: 40, maxRetries: 0 },
          transports: { adapters: new Map([["http", hangingAdapter]]) },
          session: createChunkTransportSession(1_000),
          now: () => 1_000,
          sleep: () => Effect.void,
        }),
      ),
    );

    expect(Result.isFailure(hung) && TransportFailure.$is("Timeout")(hung.failure)).toBe(true);
  });

  test("progress preserves exact YYYY-MM-DD, warns at 50%, spills past soft limit without failing, enforces SHA-256 and ownership, and discards cross-day cursors", async () => {
    const store = createInMemoryPartStore();
    const warnings: string[] = [];

    const base = {
      version: 1 as const,
      source: "calton" as const,
      day: DAY,
      runId: "run-1",
      startedAt: 1_000,
      lifetimeExpiresAt: 100_000,
      restartsThisAttempt: 0,
      retryLaterCount: 0,
      waiting: [],
      doneKeys: ["p1"],
      pageAttempts: {},
      counts: EngineProgress.emptyCounts(),
      sourceClaimedTotal: null,
      partRecords: [],
      badRows: [],
      enrichmentDiscrepancies: [],
      heldYards: [],
      discoveredYards: [],
      vehicleParts: [],
    };

    const packed = await Effect.runPromise(
      EngineProgress.packCursor(base, store, {
        warnBytes: 10,
        softLimitBytes: 20,
        onWarning: (w) => warnings.push(w),
      }),
    );

    expect(packed.exceededSoftLimit).toBe(true);
    expect(warnings.some((w) => w.includes("soft limit"))).toBe(true);

    const unpacked = await Effect.runPromise(
      EngineProgress.unpackCursor(packed.envelope, store, { source: "calton", runId: "run-1" }),
    );

    expect(unpacked.day).toBe(DAY);

    // Wrong runId rejected as ownership error.
    const wrongOwner = await Effect.runPromise(
      Effect.result(
        EngineProgress.unpackCursor(packed.envelope, store, { source: "calton", runId: "other" }),
      ),
    );

    expect(Result.isFailure(wrongOwner) && wrongOwner.failure.operation === "ownership").toBe(true);

    // Tampered R2 bytes rejected as integrity error.
    await Effect.runPromise(store.putBytes(packed.envelope.cursorKey, new Uint8Array([1, 2, 3])));

    const tampered = await Effect.runPromise(
      Effect.result(
        EngineProgress.unpackCursor(packed.envelope, store, { source: "calton", runId: "run-1" }),
      ),
    );

    expect(Result.isFailure(tampered) && tampered.failure.operation === "integrity").toBe(true);

    // Cross-day cursor restarts fresh from page 1 instead of reusing yesterday's doneKeys.
    const store2 = createInMemoryPartStore();
    const yesterdayDay: IngestionDay = "2027-01-04";

    const yesterday = await Effect.runPromise(
      EngineProgress.packCursor({ ...base, day: yesterdayDay }, store2),
    );

    const http = createHttpTransportAdapter(
      async () =>
        new Response(JSON.stringify({ cars: [{ vin: "1HGCM82633A100001" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );

    const resumed = await Effect.runPromise(
      runEngineChunk({
        definition: makeSimpleSource(),
        day: DAY,
        runId: "run-1",
        cursor: yesterday.envelope,
        partStore: store2,
        transports: { adapters: new Map([["http", http]]) },
        now: () => 5_000,
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(resumed)).toBe(true);
    expect(resumed.diagnostics.warnings.some((w) => w.includes("discarded"))).toBe(true);
  });

  test("cached-empty HIT triggers uncached retry, 24h expiry restarts once then fails on second expiry, and maxAttemptsPerPage + RetryLater cap prevent infinite loops", async () => {
    // 1. Cached-empty HIT on a car page retries uncached; fresh response succeeds.
    let calls = 0;

    const hitNoAgeAdapter = createHttpTransportAdapter(async (_u, init) => {
      calls += 1;
      const cc = new Headers(init?.headers).get("cache-control");

      if (cc !== "no-cache") {
        return new Response(JSON.stringify({ cars: [] }), {
          status: 200,
          headers: { "content-type": "application/json", "cf-cache-status": "HIT" },
        });
      }

      return new Response(JSON.stringify({ cars: [{ vin: "1HGCM82633A100001" }] }), {
        status: 200,
        headers: { "content-type": "application/json", "cf-cache-status": "DYNAMIC" },
      });
    });

    const freshOut = await Effect.runPromise(
      runEngineChunk({
        definition: makeSimpleSource(),
        day: DAY,
        runId: "hit-no-age",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: { adapters: new Map([["http", hitNoAgeAdapter]]) },
        now: () => 10_000,
        sleep: () => Effect.void,
      }),
    );

    expect(calls).toBe(2);
    expect(ChunkRunOutcome.$is("Complete")(freshOut)).toBe(true);

    // 2. 24h expired lifetime restarts once cleanly in-attempt, fails on second expiry.
    const store = createInMemoryPartStore();
    const t0 = Date.parse("2027-01-05T00:00:00.000Z");
    let nowMs = t0;

    const twoPageSource = makeSimpleSource({
      site: {
        baseUrl: "https://yard.example",
        platform: "test",
        transport: "http",
        limits: {
          spacingMs: documentedOverride(0, "Test without spacing delay."),
          maxPagesPerChunk: documentedOverride(1, "Stop after one page to simulate expiry."),
        },
      },
      start: () => ({
        pages: [
          {
            key: "p1",
            kind: "listing",
            url: "https://yard.example/1",
            expectedMime: "application/json",
            yardCode: YARD.code,
          },
          {
            key: "p2",
            kind: "listing",
            url: "https://yard.example/2",
            expectedMime: "application/json",
            yardCode: YARD.code,
          },
        ],
        initialState: undefined,
      }),
    });

    const okHttp = createHttpTransportAdapter(
      async () =>
        new Response(JSON.stringify({ cars: [{ vin: "1HGCM82633A100001" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );

    const c1 = await Effect.runPromise(
      runEngineChunk({
        definition: twoPageSource,
        day: DAY,
        runId: "expiry-test",
        cursor: null,
        partStore: store,
        transports: { adapters: new Map([["http", okHttp]]) },
        now: () => nowMs,
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("Continue")(c1)).toBe(true);

    if (!ChunkRunOutcome.$is("Continue")(c1)) return;

    // Advance past 24h -> restarts cleanly once.
    nowMs = t0 + ENGINE_LIMITS.censusLifetimeMs + 1_000;

    const c2 = await Effect.runPromise(
      runEngineChunk({
        definition: twoPageSource,
        day: DAY,
        runId: "expiry-test",
        cursor: c1.cursor,
        partStore: store,
        transports: { adapters: new Map([["http", okHttp]]) },
        now: () => nowMs,
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("Continue")(c2)).toBe(true);
    expect(c2.diagnostics.restartedFromExpiry).toBe(true);

    if (!ChunkRunOutcome.$is("Continue")(c2)) return;

    // Advance past 24h a second time -> fails cleanly.
    nowMs += ENGINE_LIMITS.censusLifetimeMs + 1_000;

    const c3 = await Effect.runPromise(
      runEngineChunk({
        definition: twoPageSource,
        day: DAY,
        runId: "expiry-test",
        cursor: c2.cursor,
        partStore: store,
        transports: { adapters: new Map([["http", okHttp]]) },
        now: () => nowMs,
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(c3)).toBe(true);

    // 3. Permanent 403 caps at maxRetryLaterAttempts instead of retrying forever.
    const refuseHttp = createHttpTransportAdapter(
      async () =>
        new Response("blocked", { status: 403, headers: { "content-type": "text/plain" } }),
    );

    const retryStore = createInMemoryPartStore();
    let retryCursor: EngineCursorEnvelope | null = null;
    let lastOutcome: ChunkRunOutcome | null = null;

    for (let i = 0; i < ENGINE_LIMITS.maxRetryLaterAttempts + 2; i += 1) {
      const out: ChunkRunOutcome = await Effect.runPromise(
        runEngineChunk({
          definition: makeSimpleSource(),
          day: DAY,
          runId: "retry-cap",
          cursor: retryCursor,
          partStore: retryStore,
          transports: { adapters: new Map([["http", refuseHttp]]) },
          now: () => t0 + i * 60_000,
          sleep: () => Effect.void,
        }),
      );

      lastOutcome = out;

      if (ChunkRunOutcome.$is("RetryLater")(out)) {
        expect(out.reason).toContain("HTTP 403");
        retryCursor = out.cursor;
        continue;
      }

      break;
    }

    expect(lastOutcome !== null && ChunkRunOutcome.$is("Failed")(lastOutcome)).toBe(true);

    if (lastOutcome !== null && ChunkRunOutcome.$is("Failed")(lastOutcome)) {
      expect(lastOutcome.reason).toContain("yard-1:transport-blocked (HTTP 403)");
    }
  });

  test("stated total tolerance uses max(3, 5%) and replay rejects truncated bundles", async () => {
    // 95 observed against 100 stated (5% exactly) -> accepted; 94 -> held.
    expect(EngineLimits.statedTotalDisagreement(95, 100)).toBeNull();
    expect(EngineLimits.statedTotalDisagreement(94, 100)).not.toBeNull();
    expect(EngineLimits.statedTotalDisagreement(7, 10)).toBeNull();
    expect(EngineLimits.statedTotalDisagreement(6, 10)).not.toBeNull();

    // Truncated .rec bundle frame rejected immediately.
    const truncBundle = encodeRecFrame(
      {
        version: 1,
        seq: 0,
        source: "calton",
        day: DAY,
        runId: "trunc-1",
        chunkSeq: 0,
        transport: "http",
        method: "GET",
        url: "https://yard.example/list",
        finalUrl: "https://yard.example/list",
        status: 200,
        fetchedAt: 1_000,
        cfCacheStatus: null,
        ageSeconds: null,
        contentType: "application/json",
        headers: {},
        requestContentType: null,
        requestBody: null,
        requestBodyTruncated: false,
        requestBodySha256: null,
        rawBytes: 100,
        sha256: "0".repeat(64),
        truncated: true,
      },
      "{}",
    );

    expect(() => recordedRunFromBundles([truncBundle])).toThrow(/Truncated/u);

    // Truncated RecordedPageEntry rejected by replayRecordedRun too.
    const entry: RecordedPageEntry = {
      envelope: {
        version: 1,
        source: "calton",
        day: DAY,
        runId: "trunc-2",
        request: { method: "GET", url: "https://yard.example/list" },
        response: {
          status: 200,
          finalUrl: "https://yard.example/list",
          headers: {},
          truncated: true,
        },
      },
      bodyText: "{}",
    };

    const rec: RecordedRun = { source: "calton", day: DAY, runId: "trunc-2", pages: [entry] };
    await expect(
      Effect.runPromise(replayRecordedRun({ definition: makeSimpleSource(), recording: rec })),
    ).rejects.toThrow(/Truncated/u);

    // 100 cars with 95 returned and claimedTotal=100 succeeds.
    const ninetyFive = Array.from({ length: 95 }, (_, i) => ({
      vin: `1HGCM82633A${String(100000 + i)}`,
      stock: `S${i}`,
    }));

    const okRec: RecordedRun = {
      source: "calton",
      day: DAY,
      runId: "tol-5pct",
      pages: [
        {
          envelope: {
            version: 1,
            source: "calton",
            day: DAY,
            runId: "tol-5pct",
            request: { method: "GET", url: "https://yard.example/list" },
            response: {
              status: 200,
              finalUrl: "https://yard.example/list",
              headers: { "content-type": "application/json" },
            },
          },
          bodyText: JSON.stringify({ cars: ninetyFive, claimedTotal: 100 }),
        },
      ],
    };

    const res = await Effect.runPromise(
      replayRecordedRun({ definition: makeSimpleSource(), recording: okRec }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(res.finalOutcome)) {
      const o = res.finalOutcome.outcomes[0];
      expect(o !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(o)).toBe(true);
    }
  });
});

describe("cross-yard shared VIN resolution", () => {
  const YARD_A: YardDefinition = { ...YARD, code: "yard-a", name: "Yard A" };
  const YARD_B: YardDefinition = { ...YARD, code: "yard-b", name: "Yard B" };

  const SHARED_VIN = "1HGCM82633A100001";
  const VIN_A2 = "1HGCM82633A100002";
  const VIN_B1 = "1HGCM82633A100003";
  const VIN_B2 = "1HGCM82633A100004";
  const VIN_B3 = "1HGCM82633A100005";

  interface CrossRow {
    readonly vin: string;
    readonly stock: string;
    readonly bad?: boolean | undefined;
  }

  const CrossPayloadSchema = Schema.fromJsonString(
    Schema.Struct({
      cars: Schema.Array(
        Schema.Struct({
          vin: Schema.String,
          stock: Schema.String,
          bad: Schema.optionalKey(Schema.Boolean),
        }),
      ),
    }),
  );

  const decodeCrossPayload = Schema.decodeUnknownSync(CrossPayloadSchema);

  const TWO_YARD_SOURCE: SourceDefinition<CrossRow, undefined> = {
    source: "calton",
    yards: { kind: "static", yards: [YARD_A, YARD_B] },
    site: {
      baseUrl: "https://yard.example",
      platform: "test",
      transport: "http",
      limits: { spacingMs: documentedOverride(0, "Unit test runs without network spacing.") },
    },
    start: () => ({
      pages: [
        {
          key: "p-a",
          kind: "listing",
          url: "https://yard.example/yard-a",
          expectedMime: "application/json",
          yardCode: YARD_A.code,
        },
        {
          key: "p-b",
          kind: "listing",
          url: "https://yard.example/yard-b",
          expectedMime: "application/json",
          yardCode: YARD_B.code,
        },
      ],
      initialState: undefined,
    }),
    read: (page, body) => {
      const parsed = decodeCrossPayload(PageBody.readText(body));
      const yardCode = page.yardCode ?? YARD_A.code;

      return {
        cars: parsed.cars.map((row) => ({ yardCode, identityKey: row.stock, row })),
      };
    },
    toVehicle: (row, yard) =>
      row.bad === true
        ? VehicleResult.rejected("bad-row", row.vin, {
            stockNumber: row.stock,
            partialVin: row.vin,
          })
        : VehicleResult.accepted(
            makeVehicle(row.vin, {
              locationCode: yard.code,
              locationName: yard.name,
              stockNumber: row.stock,
            }),
          ),
  };

  async function runTwoYards(input: {
    readonly rowsA: readonly CrossRow[];
    readonly rowsB: readonly CrossRow[];
    readonly priorA?: readonly string[] | undefined;
    readonly priorB?: readonly string[] | undefined;
  }) {
    const partStore = createInMemoryPartStore();

    const http = createHttpTransportAdapter(async (url) => {
      const href = url instanceof URL ? url.href : url;
      const cars = href.endsWith("/yard-a") ? input.rowsA : input.rowsB;

      return new Response(JSON.stringify({ cars }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const priorA = (input.priorA ?? []).map((vin, i) =>
      makeVehicle(vin, { locationCode: YARD_A.code, stockNumber: `PA-${i}` }),
    );

    const priorB = (input.priorB ?? []).map((vin, i) =>
      makeVehicle(vin, { locationCode: YARD_B.code, stockNumber: `PB-${i}` }),
    );

    const out = await Effect.runPromise(
      runEngineChunk({
        definition: TWO_YARD_SOURCE,
        day: DAY,
        runId: "cross-yard-test",
        cursor: null,
        partStore,
        transports: { adapters: new Map([["http", http]]) },
        priorState:
          priorA.length > 0 || priorB.length > 0
            ? {
                priorCountsByYard: new Map([
                  [YARD_A.code, priorA.length],
                  [YARD_B.code, priorB.length],
                ]),
                priorVehiclesByYard: new Map([
                  [YARD_A.code, priorA],
                  [YARD_B.code, priorB],
                ]),
              }
            : undefined,
        now: () => 10_000,
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(out)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(out)) throw new Error(`Unexpected outcome: ${out._tag}`);

    const entries = (
      await Promise.all(
        out.vehicleParts.map((ref) =>
          Effect.runPromise(EngineProgress.readVehiclePart(partStore, ref)),
        ),
      )
    ).flat();

    const findAccepted = (code: string) => {
      const found = out.outcomes.find(
        (o) => VerifiedYardOutcomes.$is("AcceptedYard")(o) && o.yard.code === code,
      );

      expect(found !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(found)).toBe(true);

      if (found === undefined || !VerifiedYardOutcomes.$is("AcceptedYard")(found))
        throw new Error(`Expected AcceptedYard for ${code}`);

      return found;
    };

    return {
      outA: findAccepted(YARD_A.code),
      outB: findAccepted(YARD_B.code),
      vinsA: entries
        .filter((e) => e.vehicle.locationCode === YARD_A.code)
        .map((e) => e.vehicle.vin),
      vinsB: entries
        .filter((e) => e.vehicle.locationCode === YARD_B.code)
        .map((e) => e.vehicle.vin),
      warnings: out.diagnostics.warnings,
    };
  }

  test("seen in yard A beats kept in yard B: publishes in A, drops from B kept, accepts both", async () => {
    const res = await runTwoYards({
      rowsA: [
        { vin: SHARED_VIN, stock: "SA-1" },
        { vin: VIN_A2, stock: "SA-2" },
      ],
      rowsB: [
        { vin: VIN_B1, stock: "SB-1" },
        { vin: VIN_B2, stock: "SB-2" },
        { vin: VIN_B3, stock: "SB-3" },
        { vin: SHARED_VIN, stock: "SB-BAD", bad: true },
      ],
      priorA: [VIN_A2],
      priorB: [SHARED_VIN, VIN_B1, VIN_B2, VIN_B3],
    });

    expect(res.vinsA).toEqual([SHARED_VIN, VIN_A2]);
    expect(res.vinsB).toEqual([VIN_B1, VIN_B2, VIN_B3]);
    expect(res.outA.observedCount).toBe(2);
    expect(res.outB.observedCount).toBe(3);
    expect(res.outB.keptVehicles).toEqual([]);
  });

  test("seen in both yards with unique prior owner yard B: publishes once in B, records note, accepts both", async () => {
    const res = await runTwoYards({
      rowsA: [
        { vin: SHARED_VIN, stock: "SA-1" },
        { vin: VIN_A2, stock: "SA-2" },
      ],
      rowsB: [
        { vin: SHARED_VIN, stock: "SB-1" },
        { vin: VIN_B1, stock: "SB-2" },
      ],
      priorA: [VIN_A2],
      priorB: [SHARED_VIN, VIN_B1],
    });

    expect(res.vinsA).toEqual([VIN_A2]);
    expect(res.vinsB).toEqual([SHARED_VIN, VIN_B1]);
    expect(res.outA.observedCount).toBe(1);
    expect(res.outB.observedCount).toBe(2);
    expect(
      res.warnings.some(
        (w) =>
          w.includes(SHARED_VIN) &&
          w.includes("published in yard-b (prior owner)") &&
          w.includes("omitted from [yard-a]"),
      ),
    ).toBe(true);
  });

  test("seen in both yards with neither in prior: publishes once in first yard, records note, accepts both", async () => {
    const res = await runTwoYards({
      rowsA: [
        { vin: SHARED_VIN, stock: "SA-1" },
        { vin: VIN_A2, stock: "SA-2" },
      ],
      rowsB: [
        { vin: SHARED_VIN, stock: "SB-1" },
        { vin: VIN_B1, stock: "SB-2" },
      ],
      priorA: [VIN_A2],
      priorB: [VIN_B1],
    });

    expect(res.vinsA).toEqual([SHARED_VIN, VIN_A2]);
    expect(res.vinsB).toEqual([VIN_B1]);
    expect(res.outA.observedCount).toBe(2);
    expect(res.outB.observedCount).toBe(1);
    expect(
      res.warnings.some(
        (w) =>
          w.includes(SHARED_VIN) &&
          w.includes("published in yard-a (first yard)") &&
          w.includes("omitted from [yard-b]"),
      ),
    ).toBe(true);
  });

  test("seen in both yards with both in prior: publishes once in first yard, records note, accepts both", async () => {
    const res = await runTwoYards({
      rowsA: [
        { vin: SHARED_VIN, stock: "SA-1" },
        { vin: VIN_A2, stock: "SA-2" },
      ],
      rowsB: [
        { vin: SHARED_VIN, stock: "SB-1" },
        { vin: VIN_B1, stock: "SB-2" },
      ],
      priorA: [SHARED_VIN, VIN_A2],
      priorB: [SHARED_VIN, VIN_B1],
    });

    expect(res.vinsA).toEqual([SHARED_VIN, VIN_A2]);
    expect(res.vinsB).toEqual([VIN_B1]);
    expect(res.outA.observedCount).toBe(2);
    expect(res.outB.observedCount).toBe(1);
    expect(
      res.warnings.some(
        (w) =>
          w.includes(SHARED_VIN) &&
          w.includes("published in yard-a (first yard)") &&
          w.includes("omitted from [yard-b]"),
      ),
    ).toBe(true);
  });
});

describe("request-kind cache policy and content-refusal retry limits", () => {
  test("accepts uwrench-style 3-day-old opening/config/directory shells without retrying", async () => {
    let calls = 0;

    const shellSource = makeSimpleSource({
      start: () => ({
        pages: [
          {
            key: "config",
            kind: "config-guard",
            url: "https://yard.example/config.json",
            expectedMime: "application/json",
            yardCode: YARD.code,
          },
          {
            key: "owner",
            kind: "owner-guard",
            url: "https://yard.example/contact",
            expectedMime: "text/html",
            yardCode: YARD.code,
          },
          {
            key: "shell",
            kind: "directory",
            url: "https://yard.example/inventory/",
            expectedMime: "text/html",
            yardCode: YARD.code,
          },
        ],
        initialState: undefined,
      }),
      read: (page, body) => {
        if (page.kind === "config-guard" || page.kind === "owner-guard") return {};

        if (page.kind === "directory") {
          return {
            next: [
              {
                key: "cars",
                kind: "listing",
                url: "https://yard.example/list",
                expectedMime: "application/json",
                yardCode: YARD.code,
              },
            ],
          };
        }

        const parsed = decodeSimplePayload(PageBody.readText(body));

        return {
          cars: (parsed.cars ?? []).map((row, idx) => ({
            yardCode: YARD.code,
            identityKey: row.stock ?? `id-${idx}`,
            row,
          })),
        };
      },
    });

    const http = createHttpTransportAdapter(async (input) => {
      calls += 1;
      const url = input instanceof URL ? input.href : input;

      if (url.endsWith("/list")) {
        return new Response(JSON.stringify({ cars: [{ vin: "1HGCM82633A100001" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }

      if (url.endsWith("/config.json")) {
        return new Response("{}", {
          status: 200,
          headers: {
            "content-type": "application/json",
            "cf-cache-status": "HIT",
            age: "274872",
            "cache-control": "public, max-age=2678400",
          },
        });
      }

      return new Response("<html><body>ok</body></html>", {
        status: 200,
        headers: {
          "content-type": "text/html",
          "cf-cache-status": "HIT",
          age: "274872",
          "cache-control": "public, max-age=2678400",
        },
      });
    });

    const out = await Effect.runPromise(
      runEngineChunk({
        definition: shellSource,
        day: DAY,
        runId: "uwrench-shell-age",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: { adapters: new Map([["http", http]]) },
        now: () => 10_000,
        sleep: () => Effect.void,
      }),
    );

    expect(calls).toBe(4);
    expect(ChunkRunOutcome.$is("Complete")(out)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(out)) {
      const yardOut = out.outcomes[0];
      expect(yardOut !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(yardOut)).toBe(true);
    }
  });

  test("accepts bigd-style cache HIT without Age header and notes it in run diagnostics", async () => {
    let calls = 0;

    const http = createHttpTransportAdapter(async () => {
      calls += 1;

      return new Response(JSON.stringify({ cars: [{ vin: "1HGCM82633A100001" }] }), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "cf-cache-status": "HIT",
          "cache-control": "max-age=7200",
        },
      });
    });

    const out = await Effect.runPromise(
      runEngineChunk({
        definition: makeSimpleSource(),
        day: DAY,
        runId: "bigd-hit-no-age",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: { adapters: new Map([["http", http]]) },
        now: () => 10_000,
        sleep: () => Effect.void,
      }),
    );

    expect(calls).toBe(1);
    expect(ChunkRunOutcome.$is("Complete")(out)).toBe(true);
    expect(
      out.diagnostics.warnings.some(
        (w) =>
          w.includes("Cache HIT without Age header") && w.includes("https://yard.example/list"),
      ),
    ).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(out)) {
      const yardOut = out.outcomes[0];
      expect(yardOut !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(yardOut)).toBe(true);
    }
  });

  test("rejects a 13-hour-old car-list page as not read without network-error retry loops, while accepting 12-hour-old car lists", async () => {
    const priorCar = makeVehicle("1HGCM82633A100009", {
      availableDate: "2027-01-01",
      model: "Accord",
      stockNumber: "STK-OLD",
    });

    // 1. Yard-level 13h-old listing page (age=46800): at most 1 cache-bypass retry (2 requests total),
    // yard kept with old data, and immediate Failed (never RetryLater).
    let yardCalls = 0;

    const staleYardHttp = createHttpTransportAdapter(async () => {
      yardCalls += 1;

      return new Response(JSON.stringify({ cars: [{ vin: "1HGCM82633A100001" }] }), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "cf-cache-status": "HIT",
          age: "46800",
        },
      });
    });

    const yardOut = await Effect.runPromise(
      runEngineChunk({
        definition: makeSimpleSource(),
        day: DAY,
        runId: "stale-13h-yard",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: { adapters: new Map([["http", staleYardHttp]]) },
        priorState: {
          priorCountsByYard: new Map([[YARD.code, 1]]),
          priorVehiclesByYard: new Map([[YARD.code, [priorCar]]]),
        },
        now: () => 10_000,
        sleep: () => Effect.void,
      }),
    );

    expect(yardCalls).toBe(2);
    expect(ChunkRunOutcome.$is("Failed")(yardOut)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(yardOut)) {
      const kept = yardOut.outcomes[0];
      expect(kept !== undefined && VerifiedYardOutcomes.$is("KeptYard")(kept)).toBe(true);

      if (kept !== undefined && VerifiedYardOutcomes.$is("KeptYard")(kept)) {
        expect(kept.reason).toBe("unreadable-opening");
        expect(kept.priorCount).toBe(1);
        expect(kept.observedCount).toBeNull();
      }
    }

    // 2. Sliced car-list pages: 12h-old slice (age=43200) accepted in 1 request; 13h-old slice (age=46800)
    // rejected as not read in 2 requests, preserving its prior car with its old date.
    const freshCars = Array.from({ length: 4 }, (_, i) => ({
      vin: `1HGCM82633A20000${i + 1}`,
      stock: `STK-F${i + 1}`,
    }));

    const slicedSource = makeSimpleSource({
      start: () => ({
        pages: [
          {
            key: "slice-civic",
            kind: "listing",
            url: "https://yard.example/civic",
            expectedMime: "application/json",
            yardCode: YARD.code,
            slice: { key: "civic", make: "Honda", model: "Civic", advertisedCount: 4 },
          },
          {
            key: "slice-accord",
            kind: "listing",
            url: "https://yard.example/accord",
            expectedMime: "application/json",
            yardCode: YARD.code,
            slice: { key: "accord", make: "Honda", model: "Accord", advertisedCount: 1 },
          },
        ],
        initialState: undefined,
      }),
    });

    const sliceCalls = new Map<string, number>();

    const sliceHttp = createHttpTransportAdapter(async (input) => {
      const url = input instanceof URL ? input.href : input;
      sliceCalls.set(url, (sliceCalls.get(url) ?? 0) + 1);

      if (url.endsWith("/civic")) {
        return new Response(JSON.stringify({ cars: freshCars }), {
          status: 200,
          headers: {
            "content-type": "application/json",
            "cf-cache-status": "HIT",
            age: String(ENGINE_LIMITS.maxCacheAgeSeconds),
          },
        });
      }

      return new Response(JSON.stringify({ cars: [{ vin: "1HGCM82633A200099" }] }), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "cf-cache-status": "HIT",
          age: "46800",
        },
      });
    });

    const sliceOut = await Effect.runPromise(
      runEngineChunk({
        definition: slicedSource,
        day: DAY,
        runId: "stale-13h-slice",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: { adapters: new Map([["http", sliceHttp]]) },
        priorState: {
          priorCountsByYard: new Map([[YARD.code, 5]]),
          priorVehiclesByYard: new Map([[YARD.code, [priorCar]]]),
          priorVehiclesByYardSlice: new Map([[`${YARD.code}::accord`, [priorCar]]]),
        },
        now: () => 10_000,
        sleep: () => Effect.void,
      }),
    );

    expect(sliceCalls.get("https://yard.example/civic")).toBe(1);
    expect(sliceCalls.get("https://yard.example/accord")).toBe(2);
    expect(ChunkRunOutcome.$is("Complete")(sliceOut)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(sliceOut)) {
      const accepted = sliceOut.outcomes[0];
      expect(accepted !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(accepted)).toBe(
        true,
      );

      if (accepted !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(accepted)) {
        expect(accepted.observedCount).toBe(4);
        expect(accepted.keptVehicles.map((k) => k.vin)).toEqual([priorCar.vin]);
      }
    }
  });

  test("accepts REVALIDATED car lists and never retries content parse errors like network errors", async () => {
    let revalidatedCalls = 0;

    const revalidatedHttp = createHttpTransportAdapter(async () => {
      revalidatedCalls += 1;

      return new Response(JSON.stringify({ cars: [{ vin: "1HGCM82633A100001" }] }), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "cf-cache-status": "REVALIDATED",
        },
      });
    });

    const revalidatedOut = await Effect.runPromise(
      runEngineChunk({
        definition: makeSimpleSource(),
        day: DAY,
        runId: "revalidated-car-list",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: { adapters: new Map([["http", revalidatedHttp]]) },
        now: () => 10_000,
        sleep: () => Effect.void,
      }),
    );

    expect(revalidatedCalls).toBe(1);
    expect(ChunkRunOutcome.$is("Complete")(revalidatedOut)).toBe(true);

    let badParseCalls = 0;

    const badParseHttp = createHttpTransportAdapter(async () => {
      badParseCalls += 1;

      return new Response("not-valid-json", {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const badParseOut = await Effect.runPromise(
      runEngineChunk({
        definition: makeSimpleSource(),
        day: DAY,
        runId: "content-parse-no-retry",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: { adapters: new Map([["http", badParseHttp]]) },
        now: () => 10_000,
        sleep: () => Effect.void,
      }),
    );

    expect(badParseCalls).toBe(1);
    expect(ChunkRunOutcome.$is("Failed")(badParseOut)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(badParseOut)) {
      const kept = badParseOut.outcomes[0];
      expect(kept !== undefined && VerifiedYardOutcomes.$is("KeptYard")(kept)).toBe(true);

      if (kept !== undefined && VerifiedYardOutcomes.$is("KeptYard")(kept)) {
        expect(kept.reason).toBe("unreadable-opening");
      }
    }
  });

  test("retries cached yardGuardFailure uncached once: recovers on healthy origin and preserves real guard reason on bad origin", async () => {
    const guardSource = makeSimpleSource({
      read: (_page, body) => {
        const text = PageBody.readText(body);

        if (text.includes("BAD_GUARD")) {
          return {
            yardGuardFailure: {
              yardCode: YARD.code,
              reason: "owner-or-config-changed",
              detail: text.includes("FRESH_GUARD")
                ? "Ownership guard tripped on fresh listing."
                : "Ownership guard tripped on cached listing.",
            },
          };
        }

        const parsed = decodeSimplePayload(text);

        return {
          cars: (parsed.cars ?? []).map((row, idx) => ({
            yardCode: YARD.code,
            identityKey: row.stock ?? `id-${idx}`,
            row,
          })),
        };
      },
    });

    // 1. Cached bad page (HIT) + healthy uncached origin recovers and accepts.
    let recoverCalls = 0;
    const recoverHeaders: string[] = [];

    const recoverHttp = createHttpTransportAdapter(async (_input, init) => {
      recoverCalls += 1;
      const headers = new Headers(init?.headers);
      recoverHeaders.push(headers.get("cache-control") ?? "");

      if (recoverCalls === 1) {
        return new Response("BAD_GUARD", {
          status: 200,
          headers: {
            "content-type": "application/json",
            "cf-cache-status": "HIT",
            age: "300",
          },
        });
      }

      return new Response(JSON.stringify({ cars: [{ vin: "1HGCM82633A100001" }] }), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "cf-cache-status": "BYPASS",
        },
      });
    });

    const recoveredOut = await Effect.runPromise(
      runEngineChunk({
        definition: guardSource,
        day: DAY,
        runId: "cached-guard-recovers",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: { adapters: new Map([["http", recoverHttp]]) },
        now: () => 10_000,
        sleep: () => Effect.void,
      }),
    );

    expect(recoverCalls).toBe(2);
    expect(recoverHeaders).toEqual(["", "no-cache"]);
    expect(ChunkRunOutcome.$is("Complete")(recoveredOut)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(recoveredOut)) {
      const accepted = recoveredOut.outcomes[0];
      expect(accepted !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(accepted)).toBe(
        true,
      );
    }

    // 2. Cached bad page + bad origin (guard failure on fresh fetch OR empty fresh fetch) preserves owner-or-config-changed.
    for (const [label, retryBody, retryCf, expectedDetail] of [
      [
        "uncached guard failure",
        "BAD_GUARD FRESH_GUARD",
        "BYPASS",
        "Ownership guard tripped on fresh listing.",
      ],
      [
        "still-cached guard failure",
        "BAD_GUARD FRESH_GUARD",
        "HIT",
        "Ownership guard tripped on fresh listing.",
      ],
      [
        "empty fresh response",
        JSON.stringify({ cars: [] }),
        "HIT",
        "Ownership guard tripped on cached listing.",
      ],
    ] as const) {
      let badCalls = 0;

      const badOriginHttp = createHttpTransportAdapter(async () => {
        badCalls += 1;

        if (badCalls === 1) {
          return new Response("BAD_GUARD", {
            status: 200,
            headers: {
              "content-type": "application/json",
              "cf-cache-status": "HIT",
              age: "300",
            },
          });
        }

        return new Response(retryBody, {
          status: 200,
          headers: {
            "content-type": "application/json",
            "cf-cache-status": retryCf,
            age: "300",
          },
        });
      });

      const failedOut = await Effect.runPromise(
        runEngineChunk({
          definition: guardSource,
          day: DAY,
          runId: `cached-guard-persists-${label}`,
          cursor: null,
          partStore: createInMemoryPartStore(),
          transports: { adapters: new Map([["http", badOriginHttp]]) },
          now: () => 10_000,
          sleep: () => Effect.void,
        }),
      );

      expect(badCalls, label).toBe(2);
      expect(ChunkRunOutcome.$is("Failed")(failedOut), label).toBe(true);

      if (ChunkRunOutcome.$is("Failed")(failedOut)) {
        const kept = failedOut.outcomes[0];
        expect(kept !== undefined && VerifiedYardOutcomes.$is("KeptYard")(kept), label).toBe(true);

        if (kept !== undefined && VerifiedYardOutcomes.$is("KeptYard")(kept)) {
          expect(kept.reason, label).toBe("owner-or-config-changed");
          expect(kept.detail, label).toBe(expectedDetail);
        }
      }
    }
  });

  test("does not retry mid-stream invalid UTF-8 bytes while retrying truncated multibyte UTF-8 at EOF and transient stream drops", async () => {
    const streamedSource = makeSimpleSource({
      start: () => ({
        pages: [
          {
            key: "p1",
            kind: "listing",
            url: "https://yard.example/stream",
            expectedMime: "application/json",
            streamBody: true,
            yardCode: YARD.code,
          },
        ],
        initialState: undefined,
      }),
      read: async (_page, body) => {
        let text = "";

        if (body.stream !== undefined) {
          await body.stream.forEachTextChunk((chunk) => {
            text += chunk;
          });
        } else {
          text = PageBody.readText(body);
        }

        const parsed = decodeSimplePayload(text);

        return {
          cars: (parsed.cars ?? []).map((row, idx) => ({
            yardCode: YARD.code,
            identityKey: row.stock ?? `id-${idx}`,
            row,
          })),
        };
      },
    });

    // 1. Mid-stream invalid UTF-8 bytes must fail on attempt 1 without retry.
    let midInvalidCalls = 0;

    const midInvalidUtf8Http = createHttpTransportAdapter(async () => {
      midInvalidCalls += 1;

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([0x7b, 0xff, 0xfe, 0x7d]));
          controller.close();
        },
      });

      return new Response(stream, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const midInvalidOut = await Effect.runPromise(
      runEngineChunk({
        definition: streamedSource,
        day: DAY,
        runId: "invalid-utf8-mid-stream",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: { adapters: new Map([["http", midInvalidUtf8Http]]) },
        now: () => 10_000,
        sleep: () => Effect.void,
      }),
    );

    expect(midInvalidCalls).toBe(1);
    expect(ChunkRunOutcome.$is("Failed")(midInvalidOut)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(midInvalidOut)) {
      const kept = midInvalidOut.outcomes[0];
      expect(kept !== undefined && VerifiedYardOutcomes.$is("KeptYard")(kept)).toBe(true);

      if (kept !== undefined && VerifiedYardOutcomes.$is("KeptYard")(kept)) {
        expect(kept.reason).toBe("unreadable-opening");
      }
    }

    // 2. Truncated multibyte UTF-8 sequence at EOF (mid-character network cut) retries and recovers.
    let eofTruncatedCalls = 0;

    const eofTruncatedUtf8Http = createHttpTransportAdapter(async () => {
      eofTruncatedCalls += 1;

      if (eofTruncatedCalls === 1) {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array([0x7b, 0xe2, 0x82]));
            controller.close();
          },
        });

        return new Response(stream, {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }

      return new Response(JSON.stringify({ cars: [{ vin: "1HGCM82633A100001" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const eofRecovered = await Effect.runPromise(
      runEngineChunk({
        definition: streamedSource,
        day: DAY,
        runId: "eof-truncated-utf8-retry",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: { adapters: new Map([["http", eofTruncatedUtf8Http]]) },
        now: () => 10_000,
        sleep: () => Effect.void,
      }),
    );

    expect(eofTruncatedCalls).toBe(2);
    expect(ChunkRunOutcome.$is("Complete")(eofRecovered)).toBe(true);

    // 3. Genuine transient stream read failure still retries and succeeds on the second attempt.
    let transientCalls = 0;

    const transientStreamHttp = createHttpTransportAdapter(async () => {
      transientCalls += 1;

      if (transientCalls === 1) {
        const droppingStream = new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.error(new Error("ECONNRESET mid-stream"));
          },
        });

        return new Response(droppingStream, {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }

      return new Response(JSON.stringify({ cars: [{ vin: "1HGCM82633A100001" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const recovered = await Effect.runPromise(
      runEngineChunk({
        definition: streamedSource,
        day: DAY,
        runId: "transient-stream-retry",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: { adapters: new Map([["http", transientStreamHttp]]) },
        now: () => 10_000,
        sleep: () => Effect.void,
      }),
    );

    expect(transientCalls).toBe(2);
    expect(ChunkRunOutcome.$is("Complete")(recovered)).toBe(true);
  });

  test("multi-host permanent 403 challenge holds only the challenged yard after bounded defers while healthy hosts publish", async () => {
    const badYard: YardDefinition = { ...YARD, code: "yard-bad", name: "Challenged Yard" };
    const goodYard: YardDefinition = { ...YARD, code: "yard-good", name: "Healthy Yard" };

    const multiHostSource: SourceDefinition<{ readonly vin: string }> = {
      source: "hollanderstores",
      yards: { kind: "static", yards: [badYard, goodYard] },
      site: {
        baseUrl: "https://challenged.test",
        platform: "multi-host-test",
        transport: "http",
        challengePolicy: "defer",
        limits: { spacingMs: { value: 0, reason: "Zero spacing for multi-host challenge test." } },
      },
      start: () => ({
        pages: [
          {
            key: "bad:1",
            kind: "listing",
            url: "https://challenged.test/list",
            expectedMime: "application/json",
            yardCode: badYard.code,
          },
          {
            key: "good:1",
            kind: "listing",
            url: "https://healthy.test/list",
            expectedMime: "application/json",
            yardCode: goodYard.code,
          },
        ],
        initialState: undefined,
      }),
      read(page, body) {
        if (page.yardCode === undefined) return {};

        const parsed = Schema.decodeUnknownSync(
          Schema.fromJsonString(
            Schema.Struct({ cars: Schema.Array(Schema.Struct({ vin: Schema.String })) }),
          ),
        )(body.body);

        return {
          cars: parsed.cars.map((car) => ({
            yardCode: page.yardCode ?? badYard.code,
            identityKey: car.vin,
            row: car,
          })),
        };
      },
      toVehicle: (row, yard) =>
        VehicleResult.accepted(
          makeVehicle(row.vin, {
            source: "hollanderstores",
            locationCode: yard.code,
            locationName: yard.name,
          }),
        ),
    };

    const requestLog: string[] = [];

    const http = createHttpTransportAdapter(async (input) => {
      const url = input instanceof URL ? input.href : String(input);
      requestLog.push(url);

      if (url.startsWith("https://challenged.test")) {
        return new Response("Just a moment...", {
          status: 403,
          headers: { "cf-mitigated": "challenge" },
        });
      }

      return new Response(JSON.stringify({ cars: [{ vin: "1HGCM82633A200001" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const partStore = createInMemoryPartStore();
    let clockMs = Date.parse(`${DAY}T06:00:00.000Z`);
    let cursor = null;
    const deferDelays: number[] = [];
    let finalOutcome: ChunkRunOutcome | null = null;

    for (let step = 0; step < 10; step += 1) {
      const outcome: ChunkRunOutcome = await Effect.runPromise(
        runEngineChunk({
          definition: multiHostSource,
          day: DAY,
          runId: "multi-host-permanent-challenge",
          cursor,
          partStore,
          transports: { adapters: new Map([["http", http]]) },
          now: () => clockMs,
          sleep: (ms) => Effect.sync(() => void (clockMs += ms)),
        }),
      );

      if (ChunkRunOutcome.$is("Defer")(outcome)) {
        deferDelays.push(outcome.deferMs);
        clockMs += outcome.deferMs;
        cursor = outcome.cursor;
        continue;
      }

      if (ChunkRunOutcome.$is("Continue")(outcome)) {
        cursor = outcome.cursor;
        continue;
      }

      finalOutcome = outcome;
      break;
    }

    // Healthy host ran on the very next request after the first challenge defer (never starved)
    expect(requestLog[0]).toBe("https://challenged.test/list");
    expect(requestLog[1]).toBe("https://healthy.test/list");
    // Bounded 4 challenge defers (5m -> 10m -> 20m -> 40m), then yard-bad isolated on attempt 5
    expect(deferDelays).toEqual([5 * 60_000, 10 * 60_000, 20 * 60_000, 40 * 60_000]);
    expect(finalOutcome !== null && ChunkRunOutcome.$is("Complete")(finalOutcome)).toBe(true);

    if (finalOutcome !== null && ChunkRunOutcome.$is("Complete")(finalOutcome)) {
      const badOutcome = finalOutcome.outcomes.find(
        (o) => VerifiedYardOutcomes.$is("KeptYard")(o) && o.code === badYard.code,
      );

      const goodOutcome = finalOutcome.outcomes.find(
        (o) => VerifiedYardOutcomes.$is("AcceptedYard")(o) && o.yard.code === goodYard.code,
      );

      expect(badOutcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(badOutcome)).toBe(
        true,
      );

      if (badOutcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(badOutcome)) {
        expect(badOutcome.reason).toBe("transport-blocked");
      }

      expect(
        goodOutcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(goodOutcome),
      ).toBe(true);

      if (goodOutcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(goodOutcome)) {
        expect(goodOutcome.observedCount).toBe(1);
      }
    }
  });

  test("default sources without challengePolicy return HttpError 403 unchanged on cf-mitigated challenge", async () => {
    expect(JOLIET_SOURCE.site.challengePolicy).toBeUndefined();

    const challengeHttp = createHttpTransportAdapter(
      async () =>
        new Response("Just a moment...", {
          status: 403,
          headers: { "cf-mitigated": "challenge", "retry-after": "600" },
        }),
    );

    const jolietLimits = await Effect.runPromise(EngineLimits.resolve(JOLIET_SOURCE.site.limits));
    const jolietSession = createChunkTransportSession(Date.parse(`${DAY}T06:00:00.000Z`));

    const jolietRes = await Effect.runPromise(
      Effect.result(
        EngineTransport.executePage({
          site: JOLIET_SOURCE.site,
          page: {
            key: "joliet:inventory",
            kind: "listing",
            url: `${JOLIET_SOURCE.site.baseUrl}/inventory`,
            expectedMime: "text/html",
          },
          limits: jolietLimits,
          transports: { adapters: new Map([[JOLIET_SOURCE.site.transport, challengeHttp]]) },
          session: jolietSession,
          now: () => Date.parse(`${DAY}T06:00:00.000Z`),
          sleep: () => Effect.void,
        }),
      ),
    );

    expect(Result.isFailure(jolietRes)).toBe(true);

    if (Result.isFailure(jolietRes)) {
      expect(TransportFailure.$is("HttpError")(jolietRes.failure)).toBe(true);

      if (TransportFailure.$is("HttpError")(jolietRes.failure)) {
        expect(jolietRes.failure.status).toBe(403);
      }
    }

    // Runner also preserves default HttpError 403 behavior (no 5m challenge Defer).
    const defaultSource: SourceDefinition<{ readonly vin: string }> = {
      source: "joliet",
      yards: { kind: "static", yards: [YARD] },
      site: {
        baseUrl: "https://default.test",
        platform: "default-403-test",
        transport: "http",
        limits: { spacingMs: { value: 0, reason: "Zero spacing for default 403 test." } },
      },
      start: () => ({
        pages: [
          {
            key: "default:1",
            kind: "listing",
            url: "https://default.test/inventory",
            expectedMime: "text/html",
            yardCode: YARD.code,
          },
        ],
        initialState: undefined,
      }),
      read: () => ({}),
      toVehicle: (row, yard) =>
        VehicleResult.accepted(
          makeVehicle(row.vin, {
            source: "joliet",
            locationCode: yard.code,
            locationName: yard.name,
          }),
        ),
    };

    const chunkOutcome = await Effect.runPromise(
      runEngineChunk({
        definition: defaultSource,
        day: DAY,
        runId: "default-403-cf-mitigated",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: { adapters: new Map([["http", challengeHttp]]) },
        now: () => Date.parse(`${DAY}T06:00:00.000Z`),
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("RetryLater")(chunkOutcome)).toBe(true);
  });

  test("single-origin many-yard challenge budget stops after origin limit, holds remaining queued yards, and finalizes completed yards", async () => {
    const yards: YardDefinition[] = Array.from({ length: 20 }, (_, i) => {
      const num = String(i + 1).padStart(2, "0");

      return { ...YARD, code: `yard-${num}`, name: `Yard ${num}` };
    });

    const singleOriginSource: SourceDefinition<{ readonly vin: string }> = {
      source: "pyp",
      yards: { kind: "static", yards },
      site: {
        baseUrl: "https://single-origin.test",
        platform: "single-origin-challenge-test",
        transport: "http",
        challengePolicy: "defer",
        limits: {
          spacingMs: { value: 0, reason: "Zero spacing for single-origin challenge budget test." },
        },
      },
      start: () => ({
        pages: yards.map((y) => ({
          key: `${y.code}:p1`,
          kind: "listing" as const,
          url: `https://single-origin.test/yard/${y.code}?page=1`,
          expectedMime: "application/json" as const,
          yardCode: y.code,
        })),
        initialState: undefined,
      }),
      read(page, body) {
        if (page.yardCode === undefined) return {};

        const parsed = Schema.decodeUnknownSync(
          Schema.fromJsonString(
            Schema.Struct({ cars: Schema.Array(Schema.Struct({ vin: Schema.String })) }),
          ),
        )(body.body);

        return {
          cars: parsed.cars.map((car) => ({
            yardCode: page.yardCode ?? "yard-01",
            identityKey: car.vin,
            row: car,
          })),
        };
      },
      toVehicle: (row, yard) =>
        VehicleResult.accepted(
          makeVehicle(row.vin, {
            source: "pyp",
            locationCode: yard.code,
            locationName: yard.name,
          }),
        ),
    };

    const requestLog: string[] = [];

    const http = createHttpTransportAdapter(async (input) => {
      const url = input instanceof URL ? input.href : String(input);
      requestLog.push(url);

      const match = /\/yard\/yard-(\d+)/u.exec(url);
      const yardIdx = match?.[1] ? Number(match[1]) : 99;

      if (yardIdx <= 5) {
        const vin = `1HGCM82633A3000${String(yardIdx).padStart(2, "0")}`;

        return new Response(JSON.stringify({ cars: [{ vin }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }

      return new Response("Just a moment...", {
        status: 403,
        headers: { "cf-mitigated": "challenge" },
      });
    });

    const partStore = createInMemoryPartStore();
    let clockMs = Date.parse(`${DAY}T06:00:00.000Z`);
    let cursor = null;
    const deferDelays: number[] = [];
    let finalOutcome: ChunkRunOutcome | null = null;

    for (let step = 0; step < 15; step += 1) {
      const outcome: ChunkRunOutcome = await Effect.runPromise(
        runEngineChunk({
          definition: singleOriginSource,
          day: DAY,
          runId: "single-origin-many-yard-challenge",
          cursor,
          partStore,
          transports: { adapters: new Map([["http", http]]) },
          now: () => clockMs,
          sleep: (ms) => Effect.sync(() => void (clockMs += ms)),
        }),
      );

      if (ChunkRunOutcome.$is("Defer")(outcome)) {
        deferDelays.push(outcome.deferMs);
        clockMs += outcome.deferMs;
        cursor = outcome.cursor;
        continue;
      }

      if (ChunkRunOutcome.$is("Continue")(outcome)) {
        cursor = outcome.cursor;
        continue;
      }

      finalOutcome = outcome;
      break;
    }

    // Origin challenge budget spent after 4 defers (5m -> 10m -> 20m -> 40m = 75m),
    // never looping across the remaining 14 queued yards on the same origin.
    expect(deferDelays).toEqual([5 * 60_000, 10 * 60_000, 20 * 60_000, 40 * 60_000]);
    expect(requestLog).toHaveLength(10); // 5 good yards + 5 attempts on yard-06; yards 07..20 never fetched
    expect(finalOutcome !== null && ChunkRunOutcome.$is("Complete")(finalOutcome)).toBe(true);

    if (finalOutcome !== null && ChunkRunOutcome.$is("Complete")(finalOutcome)) {
      const accepted = finalOutcome.outcomes.filter(VerifiedYardOutcomes.$is("AcceptedYard"));
      const kept = finalOutcome.outcomes.filter(VerifiedYardOutcomes.$is("KeptYard"));

      expect(accepted.map((o) => o.yard.code)).toEqual([
        "yard-01",
        "yard-02",
        "yard-03",
        "yard-04",
        "yard-05",
      ]);

      for (const a of accepted) {
        expect(a.observedCount).toBe(1);
      }

      expect(kept).toHaveLength(15);

      for (const k of kept) {
        expect(k.reason).toBe("transport-blocked");
      }

      const publishedVehicles = (
        await Effect.runPromise(
          Effect.forEach(finalOutcome.vehicleParts, (ref) =>
            EngineProgress.readVehiclePart(partStore, ref),
          ),
        )
      ).flat();

      expect(publishedVehicles).toHaveLength(5);
    }
  });

  test("emits configured userAgentProfile and deduplicates Accept headers case-insensitively", async () => {
    const runProfile = async (
      userAgentProfile: "browser" | "bot" | "weller-bot" | undefined,
      extraHeaders?: Readonly<Record<string, string>>,
    ) => {
      const captured: Record<string, string>[] = [];

      const decodeHeaders = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.String));

      const http = createHttpTransportAdapter(async (_input, init) => {
        captured.push(decodeHeaders(init?.headers));

        return new Response(JSON.stringify({ cars: [{ vin: "1HGCM82633A100001" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      });

      const base = makeSimpleSource();

      const def = {
        ...base,
        site: { ...base.site, userAgentProfile },
        start: () => ({
          pages: [
            {
              key: "p1",
              kind: "listing" as const,
              url: "https://yard.example/p1",
              expectedMime: "application/json" as const,
              extraHeaders,
              yardCode: YARD.code,
            },
          ],
          initialState: undefined,
        }),
      };

      const res = await Effect.runPromise(
        runEngineChunk({
          definition: def,
          day: DAY,
          runId: `ua-${userAgentProfile ?? "default"}`,
          cursor: null,
          partStore: createInMemoryPartStore(),
          transports: { adapters: new Map([["http", http]]) },
          now: () => 10_000,
          sleep: () => Effect.void,
        }),
      );

      expect(ChunkRunOutcome.$is("Complete")(res)).toBe(true);

      return captured[0] ?? {};
    };

    const defaultHeaders = await runProfile(undefined, { Accept: "text/html" });
    const botHeaders = await runProfile("bot", { Accept: "text/html" });

    const wellerHeaders = await runProfile("weller-bot", {
      Accept: "application/json, text/html, */*;q=0.8",
    });

    expect(defaultHeaders["user-agent"]).toContain("Chrome/");
    expect(botHeaders["user-agent"]).toBe("JunkyardIndex/1.0");
    expect(wellerHeaders["user-agent"]).toBe("Mozilla/5.0 (compatible; JunkyardIndexBot/1.0)");

    for (const hdrs of [defaultHeaders, botHeaders, wellerHeaders]) {
      const acceptKeys = Object.keys(hdrs).filter((k) => k.toLowerCase() === "accept");

      expect(acceptKeys).toEqual(["accept"]);
    }

    expect(defaultHeaders.accept).toBe("text/html");
    expect(botHeaders.accept).toBe("text/html");
    expect(wellerHeaders.accept).toBe("application/json, text/html, */*;q=0.8");
  });

  test("returns RateLimited with parsed Retry-After when sessionBootstrap form-token fetch hits HTTP 429", async () => {
    const def = makeSimpleSource({
      site: {
        baseUrl: "https://yard.example",
        platform: "test",
        transport: "http",
        sessionBootstrap: {
          url: "https://yard.example/form",
          acceptStatuses: [200],
          formTokenField: "__RequestVerificationToken",
        },
        limits: {
          spacingMs: documentedOverride(0, "Zero spacing for deterministic test."),
        },
      },
      start: () => ({
        pages: [
          {
            key: "search-1",
            kind: "listing",
            url: "https://yard.example/search",
            method: "POST",
            contentType: "application/x-www-form-urlencoded",
            body: "SelectedMake=298",
            expectedMime: "application/json",
            yardCode: YARD.code,
          },
        ],
        initialState: undefined,
      }),
    });

    const adapter = createHttpTransportAdapter(
      async () =>
        new Response("Too Many Requests", {
          status: 429,
          headers: { "retry-after": "120" },
        }),
    );

    const outcome = await Effect.runPromise(
      runEngineChunk({
        definition: def,
        day: DAY,
        runId: "bootstrap-429-retry-after",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: { adapters: new Map([["http", adapter]]) },
        now: () => 10_000,
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("Defer")(outcome)).toBe(true);

    if (ChunkRunOutcome.$is("Defer")(outcome)) {
      expect(outcome.deferMs).toBe(120_000);
      expect(outcome.reason).toContain("429");
    }
  });

  test("delivers non-redirect HTTP 307 challenge body when in allowedStatuses and merges extraHeaders cookie with jar", async () => {
    const seenCookies: (string | null)[] = [];
    let calls = 0;

    const challengeHttp = createHttpTransportAdapter(async (_input, init) => {
      calls += 1;
      seenCookies.push(new Headers(init?.headers).get("cookie"));

      if (calls === 1) {
        return new Response("<html><script>S='challenge'</script></html>", {
          status: 307,
          headers: {
            "content-type": "text/html",
            "set-cookie": "session=jar1; Path=/",
          },
        });
      }

      return new Response(JSON.stringify({ cars: [{ vin: "1HGCM82633A100001" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const challengeSource = makeSimpleSource({
      start: () => ({
        pages: [
          {
            key: "page-0",
            kind: "listing",
            url: "https://example.test/inventory",
            expectedMime: "application/json",
            followRedirects: false,
            allowedStatuses: [307],
            yardCode: YARD.code,
          },
        ],
        initialState: undefined,
      }),
      read: (_page, body) => {
        if (body.status === 307) {
          expect(body.body).toContain("challenge");

          return {
            empty: { kind: "confirmed-empty" },
            next: [
              {
                key: "page-0:retry",
                kind: "listing",
                url: "https://example.test/inventory",
                expectedMime: "application/json",
                followRedirects: false,
                extraHeaders: { cookie: "sucuri=abc123" },
                yardCode: YARD.code,
              },
            ],
            nextPlacement: "front",
          };
        }

        const parsed = decodeSimplePayload(PageBody.readText(body));

        return {
          cars: (parsed.cars ?? []).map((row, idx) => ({
            yardCode: YARD.code,
            identityKey: row.stock ?? `id-${idx}`,
            row,
          })),
        };
      },
    });

    const out = await Effect.runPromise(
      runEngineChunk({
        definition: challengeSource,
        day: DAY,
        runId: "sucuri-307-challenge",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: { adapters: new Map([["http", challengeHttp]]) },
        now: () => 10_000,
        sleep: () => Effect.void,
      }),
    );

    expect(calls).toBe(2);
    expect(seenCookies).toEqual([null, "sucuri=abc123; session=jar1"]);
    expect(ChunkRunOutcome.$is("Complete")(out)).toBe(true);
  });

  test("dedupes merged extraHeaders.cookie by name so explicit cookies override stale jar values", async () => {
    const seenCookies: (string | null)[] = [];
    let calls = 0;

    const http = createHttpTransportAdapter(async (_input, init) => {
      calls += 1;
      seenCookies.push(new Headers(init?.headers).get("cookie"));

      if (calls === 1) {
        const headers = new Headers({ "content-type": "text/html" });
        headers.append("set-cookie", "session=jar1; Path=/");
        headers.append("set-cookie", "sucuri=old; Path=/");

        return new Response("ok", { status: 200, headers });
      }

      return new Response("{}", {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const limits = await Effect.runPromise(
      EngineLimits.resolve({
        spacingMs: documentedOverride(0, "Test without pacing delay."),
      }),
    );

    const session = createChunkTransportSession(1_000);

    const site = {
      baseUrl: "https://yard.example",
      platform: "test",
      transport: "http" as const,
      sessionBootstrap: { url: "https://yard.example/boot", acceptStatuses: [200] },
    };

    await Effect.runPromise(
      EngineTransport.executePage({
        site,
        page: {
          key: "p1",
          kind: "listing",
          url: "https://yard.example/list",
          expectedMime: "application/json",
          extraHeaders: { Cookie: "sucuri=new; extra=2" },
        },
        limits,
        transports: { adapters: new Map([["http", http]]) },
        session,
        now: () => 1_000,
        sleep: () => Effect.void,
      }),
    );

    expect(seenCookies[1]).toBe("sucuri=new; extra=2; session=jar1");
  });

  test("rejects HTTP 206 and Content-Range partial responses fail-closed", async () => {
    const limits = await Effect.runPromise(
      EngineLimits.resolve({
        spacingMs: documentedOverride(0, "Test without pacing delay."),
      }),
    );

    const site = {
      baseUrl: "https://yard.example",
      platform: "test",
      transport: "http" as const,
    };

    const page: PageRequest = {
      key: "p1",
      kind: "listing",
      url: "https://yard.example/list",
      expectedMime: "text/html",
    };

    const http206 = createHttpTransportAdapter(
      async () =>
        new Response("<html>partial</html>", {
          status: 206,
          headers: { "content-type": "text/html" },
        }),
    );

    const res206 = await Effect.runPromise(
      Effect.result(
        EngineTransport.executePage({
          site,
          page,
          limits,
          transports: { adapters: new Map([["http", http206]]) },
          session: createChunkTransportSession(1_000),
          now: () => 1_000,
          sleep: () => Effect.void,
        }),
      ),
    );

    expect(Result.isFailure(res206) && TransportFailure.$is("HttpError")(res206.failure)).toBe(
      true,
    );

    const httpContentRange = createHttpTransportAdapter(
      async () =>
        new Response("<html>partial</html>", {
          status: 200,
          headers: {
            "content-type": "text/html",
            "content-range": "bytes 0-19/100",
          },
        }),
    );

    const resRange = await Effect.runPromise(
      Effect.result(
        EngineTransport.executePage({
          site,
          page,
          limits,
          transports: { adapters: new Map([["http", httpContentRange]]) },
          session: createChunkTransportSession(1_000),
          now: () => 1_000,
          sleep: () => Effect.void,
        }),
      ),
    );

    expect(Result.isFailure(resRange) && TransportFailure.$is("HttpError")(resRange.failure)).toBe(
      true,
    );
  });

  test("emits exact User-Agent for each typed userAgentProfile and preserves Cache-Control extraHeaders", async () => {
    const limits = await Effect.runPromise(
      EngineLimits.resolve({
        spacingMs: documentedOverride(0, "Test without pacing delay."),
      }),
    );

    const cases = [
      {
        profile: undefined,
        expectedUa:
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36",
        cacheControl: undefined,
      },
      {
        profile: "browser" as const,
        expectedUa:
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36",
        cacheControl: undefined,
      },
      {
        profile: "bot" as const,
        expectedUa: "JunkyardIndex/1.0",
        cacheControl: undefined,
      },
      {
        profile: "mozilla-minimal" as const,
        expectedUa: "Mozilla/5.0",
        cacheControl: "no-cache",
      },
      {
        profile: "bot-compatible" as const,
        expectedUa: "Mozilla/5.0 (compatible; JunkyardIndexBot/1.0)",
        cacheControl: "no-cache",
      },
    ] as const;

    for (const tc of cases) {
      const seen: { readonly ua: string | null; readonly cc: string | null }[] = [];

      const http = createHttpTransportAdapter(async (_input, init) => {
        const headers = new Headers(init?.headers);
        seen.push({
          ua: headers.get("user-agent"),
          cc: headers.get("cache-control"),
        });

        return new Response("<html></html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      });

      await Effect.runPromise(
        EngineTransport.executePage({
          site: {
            baseUrl: "https://yard.example",
            platform: "test",
            transport: "http",
            userAgentProfile: tc.profile,
          },
          page: {
            key: `ua-${tc.profile ?? "default"}`,
            kind: "listing",
            url: "https://yard.example/list",
            expectedMime: "text/html",
            extraHeaders:
              tc.cacheControl !== undefined ? { "cache-control": tc.cacheControl } : undefined,
          },
          limits,
          transports: { adapters: new Map([["http", http]]) },
          session: createChunkTransportSession(1_000),
          now: () => 1_000,
          sleep: () => Effect.void,
        }),
      );

      expect(seen).toEqual([{ ua: tc.expectedUa, cc: tc.cacheControl ?? null }]);
    }
  });
});

describe("ReadOutcome.softBlocked and ReadOutcome.warnings", () => {
  type SimpleTestRow = { readonly vin: string; readonly stock?: string | undefined };

  type SoftBlockState = { readonly deferralsSeen: number };

  test("defers unscoped softBlocked with explicit retryAfterMs (clamped to cap), preserves state, emits warnings, and recovers on resume", async () => {
    let calls = 0;
    const { onPageFailure: _ignored, ...baseSource } = makeSimpleSource();

    const source: SourceDefinition<SimpleTestRow, SoftBlockState> = {
      ...baseSource,
      start: () => ({
        pages: [
          {
            key: "dir",
            kind: "directory",
            url: "https://yard.example/directory",
            expectedMime: "application/json",
          },
        ],
        initialState: { deferralsSeen: 0 },
      }),
      read: (page, body, ctx) => {
        if (page.key === "dir") {
          const parsed = decodeSimplePayload(PageBody.readText(body));

          if ((parsed.cars?.length ?? 0) === 0) {
            const nextCount = ctx.state.deferralsSeen + 1;

            return {
              warnings: [`Challenge wave ${nextCount}`],
              softBlocked: {
                reason: `Bot challenge wave ${nextCount}`,
                // Second wave requests 2 hours to prove clamping to 1h retryAfterDeferCapMs.
                retryAfterMs: nextCount === 1 ? 15 * 60_000 : 2 * 60 * 60_000,
              },
              state: { deferralsSeen: nextCount },
            };
          }

          return {
            warnings: [`Recovered after ${ctx.state.deferralsSeen} deferral(s)`],
            next: [
              {
                key: "list",
                kind: "listing",
                url: "https://yard.example/list",
                expectedMime: "application/json",
                yardCode: YARD.code,
              },
            ],
          };
        }

        const parsed = decodeSimplePayload(PageBody.readText(body));

        return {
          warnings: ["Listing warning"],
          cars: (parsed.cars ?? []).map((row, idx) => ({
            yardCode: YARD.code,
            identityKey: row.stock ?? `id-${idx}`,
            row,
          })),
        };
      },
    };

    const http = createHttpTransportAdapter(async (input) => {
      calls += 1;
      const url = input instanceof URL ? input.href : input;

      if (url.endsWith("/directory")) {
        const body =
          calls <= 2 ? { cars: [] } : { cars: [{ vin: "1HGCM82633A100001", stock: "READY" }] };

        return new Response(JSON.stringify(body), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }

      return new Response(JSON.stringify({ cars: [{ vin: "1HGCM82633A100001" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const partStore = createInMemoryPartStore();
    const collectedWarnings: string[] = [];

    const runChunk = (cursor: EngineCursorEnvelope | null) =>
      Effect.runPromise(
        runEngineChunk({
          definition: source,
          day: DAY,
          runId: "soft-block-test",
          cursor,
          partStore,
          transports: { adapters: new Map([["http", http]]) },
          now: () => 10_000,
          sleep: () => Effect.void,
          onWarning: (w) => void collectedWarnings.push(w),
        }),
      );

    // Chunk 1: softBlocked with 15-minute explicit retryAfterMs.
    const chunk1 = await runChunk(null);
    expect(ChunkRunOutcome.$is("RetryLater")(chunk1)).toBe(true);

    if (!ChunkRunOutcome.$is("RetryLater")(chunk1)) return;

    expect(chunk1.retryAfterMs).toBe(15 * 60_000);
    expect(chunk1.reason).toBe("Bot challenge wave 1");
    expect(chunk1.diagnostics.warnings).toContain("Challenge wave 1");

    // Chunk 2: resumes with preserved state (deferralsSeen = 1), clamps 2h to 1h cap.
    const chunk2 = await runChunk(chunk1.cursor);
    expect(ChunkRunOutcome.$is("RetryLater")(chunk2)).toBe(true);

    if (!ChunkRunOutcome.$is("RetryLater")(chunk2)) return;

    expect(chunk2.retryAfterMs).toBe(60 * 60_000);
    expect(chunk2.reason).toBe("Bot challenge wave 2");
    expect(chunk2.diagnostics.warnings).toContain("Challenge wave 2");

    // Chunk 3: directory succeeds with state intact, proceeds to listing, emits both warnings.
    const chunk3 = await runChunk(chunk2.cursor);
    expect(ChunkRunOutcome.$is("Complete")(chunk3)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(chunk3)) return;

    expect(calls).toBe(4);
    expect(chunk3.diagnostics.warnings).toEqual([
      "Recovered after 2 deferral(s)",
      "Listing warning",
    ]);
    expect(collectedWarnings).toEqual([
      "Challenge wave 1",
      "Challenge wave 2",
      "Recovered after 2 deferral(s)",
      "Listing warning",
    ]);
  });

  test("isolates yard-scoped softBlocked to the affected yard while accepting healthy sibling yards", async () => {
    const yardA = { ...YARD, code: "yard-a" };
    const yardB = { ...YARD, code: "yard-b" };

    const multiYardSource: SourceDefinition<SimpleTestRow, undefined> = {
      ...makeSimpleSource(),
      yards: { kind: "static", yards: [yardA, yardB] },
      start: () => ({
        pages: [
          {
            key: "list-a",
            kind: "listing",
            url: "https://yard.example/a",
            expectedMime: "application/json",
            yardCode: yardA.code,
          },
          {
            key: "list-b",
            kind: "listing",
            url: "https://yard.example/b",
            expectedMime: "application/json",
            yardCode: yardB.code,
          },
        ],
        initialState: undefined,
      }),
      read: (page, body) => {
        if (page.yardCode === yardA.code) {
          return {
            warnings: ["Yard A hit bot wall"],
            softBlocked: { reason: "Yard A challenged", retryAfterMs: 15 * 60_000 },
          };
        }

        const parsed = decodeSimplePayload(PageBody.readText(body));

        return {
          cars: (parsed.cars ?? []).map((row, idx) => ({
            yardCode: yardB.code,
            identityKey: row.stock ?? `id-${idx}`,
            row,
          })),
        };
      },
    };

    const http = createHttpTransportAdapter(
      async () =>
        new Response(JSON.stringify({ cars: [{ vin: "1HGCM82633A100001" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );

    const out = await Effect.runPromise(
      runEngineChunk({
        definition: multiYardSource,
        day: DAY,
        runId: "yard-soft-block",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: { adapters: new Map([["http", http]]) },
        now: () => 10_000,
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(out)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(out)) return;

    expect(out.diagnostics.warnings).toContain("Yard A hit bot wall");
    const outA = out.outcomes.find((o) => VerifiedYardOutcomes.$is("KeptYard")(o));
    const outB = out.outcomes.find((o) => VerifiedYardOutcomes.$is("AcceptedYard")(o));
    expect(outA !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outA)).toBe(true);
    expect(outB !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outB)).toBe(true);

    if (outA !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outA)) {
      expect(outA.code).toBe("yard-a");
      expect(outA.reason).toBe("transport-blocked");
    }
  });
});

describe("realVinConflictPolicy quarantine", () => {
  test("quarantine-on-ymm-mismatch keeps URL-only duplicates while quarantining YMM mismatches and shared-stock different-VIN conflicts across chunks", async () => {
    const RowSchema = Schema.Struct({
      vin: Schema.String,
      year: Schema.Int,
      make: Schema.String,
      model: Schema.String,
      stock: Schema.String,
      detailsUrl: Schema.String,
    });

    type Row = typeof RowSchema.Type;

    const decodeRows = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(RowSchema)));

    const base = makeSimpleSource();

    const makePolicySource = (
      policy: "quarantine-on-ymm-mismatch" | "quarantine-on-identity-mismatch",
    ): SourceDefinition<Row> => ({
      source: "bigd",
      realVinConflictPolicy: policy,
      yards: base.yards,
      site: {
        ...base.site,
        limits: {
          maxPagesPerChunk: { value: 1, reason: "Force chunk boundary between listing pages." },
        },
      },
      start: () => ({
        pages: [
          {
            key: "p1",
            kind: "listing",
            url: "https://yard.example/p1",
            expectedMime: "application/json",
            yardCode: YARD.code,
          },
          {
            key: "p2",
            kind: "listing",
            url: "https://yard.example/p2",
            expectedMime: "application/json",
            yardCode: YARD.code,
          },
        ],
        initialState: undefined,
      }),
      read(_page, body) {
        const rows = decodeRows(body.body);

        return {
          cars: rows.map((row) => ({
            yardCode: YARD.code,
            identityKey: `${row.stock}:${row.detailsUrl}`,
            row,
          })),
        };
      },
      toVehicle(row, yard) {
        return VehicleResult.accepted({
          source: "bigd",
          vin: row.vin,
          year: row.year,
          make: row.make,
          model: row.model,
          color: null,
          stockNumber: row.stock,
          imageUrl: null,
          availableDate: null,
          locationCode: yard.code,
          locationName: yard.name,
          locationCity: yard.city,
          state: yard.stateName,
          stateAbbr: yard.state,
          lat: yard.lat ?? 0,
          lng: yard.lng ?? 0,
          section: null,
          row: null,
          space: null,
          detailsUrl: row.detailsUrl,
          partsUrl: null,
          pricesUrl: null,
          engine: null,
          trim: null,
          transmission: null,
        });
      },
    });

    const pageBodies = new Map<string, readonly Row[]>([
      [
        "https://yard.example/p1",
        [
          {
            vin: "1GYS4CEF6BR190598",
            year: 2015,
            make: "Honda",
            model: "CRV",
            stock: "TA089",
            detailsUrl: "https://yard.example/product/2015-honda-crv-ta089/",
          },
          {
            vin: "WVGBV7AX6DW533144",
            year: 2013,
            make: "Volkswagen",
            model: "TIGUAN",
            stock: "QA303",
            detailsUrl: "https://yard.example/product/2013-vw-tiguan-qa303/",
          },
          {
            vin: "5N1AZ3BS4SC111240",
            year: 2025,
            make: "Nissan",
            model: "MURANO",
            stock: "B2B370",
            detailsUrl: "https://yard.example/product/2025-nissan-murano-b2b370/",
          },
          {
            vin: "1HGCM82633A100001",
            year: 2020,
            make: "Honda",
            model: "ACCORD",
            stock: "B2B371",
            detailsUrl: "https://yard.example/product/2020-honda-accord-b2b371/",
          },
          {
            vin: "1HGCM82633A100002",
            year: 2021,
            make: "Honda",
            model: "CIVIC",
            stock: "B2B372",
            detailsUrl: "https://yard.example/product/2021-honda-civic-b2b372/",
          },
          {
            vin: "1HGCM82633A100003",
            year: 2022,
            make: "Honda",
            model: "PILOT",
            stock: "B2B373",
            detailsUrl: "https://yard.example/product/2022-honda-pilot-b2b373/",
          },
          {
            vin: "1HGCM82633A100004",
            year: 2022,
            make: "Honda",
            model: "CRV",
            stock: "B2B374",
            detailsUrl: "https://yard.example/product/2022-honda-crv-b2b374/",
          },
          {
            vin: "1HGCM82633A100005",
            year: 2022,
            make: "Honda",
            model: "HRV",
            stock: "B2B375",
            detailsUrl: "https://yard.example/product/2022-honda-hrv-b2b375/",
          },
          {
            vin: "1HGCM82633A100006",
            year: 2022,
            make: "Honda",
            model: "ODYSSEY",
            stock: "B2B376",
            detailsUrl: "https://yard.example/product/2022-honda-odyssey-b2b376/",
          },
          {
            vin: "1HGCM82633A100007",
            year: 2022,
            make: "Honda",
            model: "PASSPORT",
            stock: "B2B377",
            detailsUrl: "https://yard.example/product/2022-honda-passport-b2b377/",
          },
          {
            vin: "1HGCM82633A100008",
            year: 2022,
            make: "Honda",
            model: "RIDGELINE",
            stock: "B2B378",
            detailsUrl: "https://yard.example/product/2022-honda-ridgeline-b2b378/",
          },
          {
            vin: "1HGCM82633A100009",
            year: 2022,
            make: "Honda",
            model: "FIT",
            stock: "B2B379",
            detailsUrl: "https://yard.example/product/2022-honda-fit-b2b379/",
          },
          {
            vin: "1HGCM82633A100010",
            year: 2022,
            make: "Honda",
            model: "INSIGHT",
            stock: "B2B380",
            detailsUrl: "https://yard.example/product/2022-honda-insight-b2b380/",
          },
          {
            vin: "2T1BURHE0JC000001",
            year: 2018,
            make: "Toyota",
            model: "COROLLA",
            stock: "DUPSTK",
            detailsUrl: "https://yard.example/product/2018-toyota-corolla-dupstk/",
          },
        ],
      ],
      [
        "https://yard.example/p2",
        [
          {
            vin: "1GYS4CEF6BR190598",
            year: 2011,
            make: "Cadillac",
            model: "ESCALADE",
            stock: "SA035",
            detailsUrl: "https://yard.example/product/2011-cadillac-escalade-sa035/",
          },
          {
            vin: "WVGBV7AX6DW533144",
            year: 2013,
            make: "Volkswagen",
            model: "TIGUAN",
            stock: "QA303",
            detailsUrl: "https://yard.example/product/2013-vw-tiguan-qa303-2/",
          },
          {
            vin: "2T1BURHE0JC000002",
            year: 2019,
            make: "Toyota",
            model: "CAMRY",
            stock: "DUPSTK",
            detailsUrl: "https://yard.example/product/2019-toyota-camry-dupstk/",
          },
        ],
      ],
    ]);

    const runWithPolicy = async (
      policy: "quarantine-on-ymm-mismatch" | "quarantine-on-identity-mismatch",
    ) => {
      const partStore = createInMemoryPartStore();

      const http = createHttpTransportAdapter(async (input) => {
        const url = input instanceof URL ? input.href : input;

        return new Response(JSON.stringify(pageBodies.get(url) ?? []), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      });

      const def = makePolicySource(policy);

      const chunk1 = await Effect.runPromise(
        runEngineChunk({
          definition: def,
          day: DAY,
          runId: `quarantine-${policy}`,
          cursor: null,
          partStore,
          transports: { adapters: new Map([["http", http]]) },
          now: () => 10_000,
          sleep: () => Effect.void,
        }),
      );

      expect(ChunkRunOutcome.$is("Continue")(chunk1)).toBe(true);

      if (!ChunkRunOutcome.$is("Continue")(chunk1)) throw new Error("Expected Continue");

      const chunk2 = await Effect.runPromise(
        runEngineChunk({
          definition: def,
          day: DAY,
          runId: `quarantine-${policy}`,
          cursor: chunk1.cursor,
          partStore,
          transports: { adapters: new Map([["http", http]]) },
          now: () => 20_000,
          sleep: () => Effect.void,
        }),
      );

      expect(ChunkRunOutcome.$is("Complete")(chunk2)).toBe(true);

      if (!ChunkRunOutcome.$is("Complete")(chunk2)) throw new Error("Expected Complete");

      const vehicles = (
        await Effect.runPromise(
          Effect.forEach(chunk2.vehicleParts, (ref) =>
            EngineProgress.readVehiclePart(partStore, ref),
          ),
        )
      ).flat();

      return { chunk2, vins: vehicles.map((entry) => entry.vehicle.vin).sort() };
    };

    const ymm = await runWithPolicy("quarantine-on-ymm-mismatch");

    expect(ymm.vins).toEqual([
      "1HGCM82633A100001",
      "1HGCM82633A100002",
      "1HGCM82633A100003",
      "1HGCM82633A100004",
      "1HGCM82633A100005",
      "1HGCM82633A100006",
      "1HGCM82633A100007",
      "1HGCM82633A100008",
      "1HGCM82633A100009",
      "1HGCM82633A100010",
      "5N1AZ3BS4SC111240",
      "WVGBV7AX6DW533144",
    ]);
    // URL-only duplicate (QA303 vs QA303-2) is kept; YMM conflict and shared-stock different-VIN pair are quarantined.
    expect(ymm.vins).not.toContain("1GYS4CEF6BR190598");
    expect(ymm.vins).not.toContain("2T1BURHE0JC000001");
    expect(ymm.vins).not.toContain("2T1BURHE0JC000002");
    expect(ymm.chunk2.counts).toMatchObject({
      raw: 17,
      accepted: 15,
      rejected: 0,
      duplicates: 2,
    });

    // Contrast: quarantine-on-identity-mismatch quarantines the URL-only duplicate but ignores shared stock across distinct URLs.
    const identity = await runWithPolicy("quarantine-on-identity-mismatch");

    expect(identity.vins).not.toContain("WVGBV7AX6DW533144");
    expect(identity.vins).not.toContain("1GYS4CEF6BR190598");
    expect(identity.vins).toContain("2T1BURHE0JC000001");
    expect(identity.vins).toContain("2T1BURHE0JC000002");
  });
});

describe("opt-in end-to-start crawl pacing and retryable read outcomes", () => {
  test("preserves default start-to-start pacing (including live joliet) without saving or seeding lastRequestFinishedAtByLane", async () => {
    expect(JOLIET_SOURCE.site.pacing).toBeUndefined();

    const makePages = (): readonly PageRequest[] => [
      {
        key: "p1",
        kind: "listing",
        url: "https://yard.example/p1",
        expectedMime: "application/json",
        yardCode: YARD.code,
      },
      {
        key: "p2",
        kind: "listing",
        url: "https://yard.example/p2",
        expectedMime: "application/json",
        yardCode: YARD.code,
      },
      {
        key: "p3",
        kind: "listing",
        url: "https://yard.example/p3",
        expectedMime: "application/json",
        yardCode: YARD.code,
      },
    ];

    // 1. Within a single multi-page chunk: default pacing measures start-to-start
    //    (a 3,000 ms response under 4,000 ms spacing only sleeps 1,000 ms).
    const sameChunkStarts: number[] = [];
    const sameChunkSleeps: number[] = [];
    let t = 100_000;

    const defaultSingleChunkSource = makeSimpleSource({
      site: {
        baseUrl: "https://yard.example",
        platform: "test",
        transport: "http",
        limits: {
          spacingMs: documentedOverride(4_000, "Verify default start-to-start spacing."),
          maxPagesPerChunk: documentedOverride(5, "Run all pages inside one chunk."),
        },
      },
      start: () => ({ pages: makePages(), initialState: undefined }),
    });

    const slowHttp1 = createHttpTransportAdapter(async (input) => {
      const url = input instanceof URL ? input.href : input;
      sameChunkStarts.push(t);
      t += 3_000;

      const vin = url.endsWith("/p1")
        ? "1HGCM82633A100001"
        : url.endsWith("/p2")
          ? "1HGCM82633A100002"
          : "1HGCM82633A100003";

      return new Response(JSON.stringify({ cars: [{ vin }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const singleOut = await Effect.runPromise(
      runEngineChunk({
        definition: defaultSingleChunkSource,
        day: DAY,
        runId: "default-start-to-start-single",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: { adapters: new Map([["http", slowHttp1]]) },
        now: () => t,
        sleep: (ms) =>
          Effect.sync(() => {
            sameChunkSleeps.push(ms);
            t += ms;
          }),
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(singleOut)).toBe(true);
    expect(sameChunkStarts).toEqual([100_000, 104_000, 108_000]);
    expect(sameChunkSleeps).toEqual([1_000, 1_000]);

    // 2. Across chunk boundaries: default pacing does NOT persist or seed lastRequestFinishedAtByLane.
    const crossChunkStarts: number[] = [];
    const crossChunkSleeps: number[] = [];
    let clockMs = 200_000;

    const defaultChunkedSource = makeSimpleSource({
      site: {
        baseUrl: "https://yard.example",
        platform: "test",
        transport: "http",
        limits: {
          spacingMs: documentedOverride(4_000, "Verify default pacing skips cursor persistence."),
          maxPagesPerChunk: documentedOverride(1, "Force chunk boundary after every page."),
        },
      },
      start: () => ({ pages: makePages(), initialState: undefined }),
    });

    const slowHttp2 = createHttpTransportAdapter(async (input) => {
      const url = input instanceof URL ? input.href : input;
      crossChunkStarts.push(clockMs);
      clockMs += 3_000;

      const vin = url.endsWith("/p1")
        ? "1HGCM82633A100001"
        : url.endsWith("/p2")
          ? "1HGCM82633A100002"
          : "1HGCM82633A100003";

      return new Response(JSON.stringify({ cars: [{ vin }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const store = createInMemoryPartStore();
    let cursor: EngineCursorEnvelope | null = null;
    let chunks = 0;

    for (;;) {
      const out: ChunkRunOutcome = await Effect.runPromise(
        runEngineChunk({
          definition: defaultChunkedSource,
          day: DAY,
          runId: "default-start-to-start-chunked",
          cursor,
          partStore: store,
          transports: { adapters: new Map([["http", slowHttp2]]) },
          now: () => clockMs,
          sleep: (ms) =>
            Effect.sync(() => {
              crossChunkSleeps.push(ms);
              clockMs += ms;
            }),
        }),
      );

      chunks += 1;

      if (ChunkRunOutcome.$is("Continue")(out)) {
        const unpacked = await Effect.runPromise(
          EngineProgress.unpackCursor(out.cursor, store, {
            source: defaultChunkedSource.source,
            runId: "default-start-to-start-chunked",
          }),
        );

        expect(unpacked.lastRequestFinishedAtByLane).toBeUndefined();
        cursor = out.cursor;
        continue;
      }

      expect(ChunkRunOutcome.$is("Complete")(out)).toBe(true);
      break;
    }

    expect(chunks).toBe(3);
    expect(crossChunkStarts).toEqual([200_000, 203_000, 206_000]);
    expect(crossChunkSleeps).toEqual([]);
  });

  test("measures spacing from request completion to next request start when pacing is end-to-start and persists across chunks", async () => {
    const startTimes: number[] = [];
    const finishTimes: number[] = [];
    const sleepCalls: number[] = [];
    let clockMs = 100_000;

    const pacedSource = makeSimpleSource({
      site: {
        baseUrl: "https://yard.example",
        platform: "test",
        transport: "http",
        pacing: "end-to-start",
        limits: {
          spacingMs: documentedOverride(4_000, "Origin requires strict 4s end-to-start gap."),
          maxPagesPerChunk: documentedOverride(1, "Force chunk boundary after every page."),
        },
      },
      start: () => ({
        pages: [
          {
            key: "p1",
            kind: "listing",
            url: "https://yard.example/p1",
            expectedMime: "application/json",
            yardCode: YARD.code,
          },
          {
            key: "p2",
            kind: "listing",
            url: "https://yard.example/p2",
            expectedMime: "application/json",
            yardCode: YARD.code,
          },
          {
            key: "p3",
            kind: "listing",
            url: "https://yard.example/p3",
            expectedMime: "application/json",
            yardCode: YARD.code,
          },
        ],
        initialState: undefined,
      }),
    });

    const slowHttp = createHttpTransportAdapter(async (input) => {
      const url = input instanceof URL ? input.href : input;
      startTimes.push(clockMs);
      clockMs += 3_000;
      finishTimes.push(clockMs);

      const vin = url.endsWith("/p1")
        ? "1HGCM82633A100001"
        : url.endsWith("/p2")
          ? "1HGCM82633A100002"
          : "1HGCM82633A100003";

      return new Response(JSON.stringify({ cars: [{ vin }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const store = createInMemoryPartStore();
    let cursor: EngineCursorEnvelope | null = null;
    let chunks = 0;

    for (;;) {
      const out: ChunkRunOutcome = await Effect.runPromise(
        runEngineChunk({
          definition: pacedSource,
          day: DAY,
          runId: "spacing-chunk-boundary",
          cursor,
          partStore: store,
          transports: { adapters: new Map([["http", slowHttp]]) },
          now: () => clockMs,
          sleep: (ms) =>
            Effect.sync(() => {
              sleepCalls.push(ms);
              clockMs += ms;
            }),
        }),
      );

      chunks += 1;

      if (ChunkRunOutcome.$is("Continue")(out)) {
        const unpacked = await Effect.runPromise(
          EngineProgress.unpackCursor(out.cursor, store, {
            source: pacedSource.source,
            runId: "spacing-chunk-boundary",
          }),
        );

        expect(unpacked.lastRequestFinishedAtByLane).toBeDefined();
        cursor = out.cursor;
        continue;
      }

      expect(ChunkRunOutcome.$is("Complete")(out)).toBe(true);
      break;
    }

    expect(chunks).toBe(3);
    expect(startTimes).toEqual([100_000, 107_000, 114_000]);
    expect(finishTimes).toEqual([103_000, 110_000, 117_000]);
    expect(sleepCalls).toEqual([4_000, 4_000]);

    const sameChunkStarts: number[] = [];
    const sameChunkFinishes: number[] = [];
    const sameChunkSleeps: number[] = [];
    let t = 200_000;

    const multiPageSource = makeSimpleSource({
      site: {
        baseUrl: "https://yard.example",
        platform: "test",
        transport: "http",
        pacing: "end-to-start",
        limits: {
          spacingMs: documentedOverride(4_000, "Origin requires strict 4s end-to-start gap."),
          maxPagesPerChunk: documentedOverride(5, "Run all pages inside one chunk."),
        },
      },
      start: pacedSource.start,
    });

    const slowHttp2 = createHttpTransportAdapter(async (input) => {
      const url = input instanceof URL ? input.href : input;
      sameChunkStarts.push(t);
      t += 3_000;
      sameChunkFinishes.push(t);

      const vin = url.endsWith("/p1")
        ? "1HGCM82633A100001"
        : url.endsWith("/p2")
          ? "1HGCM82633A100002"
          : "1HGCM82633A100003";

      return new Response(JSON.stringify({ cars: [{ vin }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const singleChunkOut = await Effect.runPromise(
      runEngineChunk({
        definition: multiPageSource,
        day: DAY,
        runId: "spacing-same-chunk",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: { adapters: new Map([["http", slowHttp2]]) },
        now: () => t,
        sleep: (ms) =>
          Effect.sync(() => {
            sameChunkSleeps.push(ms);
            t += ms;
          }),
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(singleChunkOut)).toBe(true);
    expect(sameChunkStarts).toEqual([200_000, 207_000, 214_000]);
    expect(sameChunkFinishes).toEqual([203_000, 210_000, 217_000]);
    expect(sameChunkSleeps).toEqual([4_000, 4_000]);
  });

  test("bounds retryable soft-blocked and census-drift read outcomes without infinite loops", async () => {
    let softCalls = 0;

    const alwaysSoftBlocked = makeSimpleSource({
      read: () => {
        softCalls += 1;

        return {
          retryable: { kind: "soft-blocked", reason: "HTTP 200 challenge interstitial" },
        };
      },
    });

    const okHttp = createHttpTransportAdapter(
      async () =>
        new Response("{}", {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );

    const softStore = createInMemoryPartStore();
    let softCursor: EngineCursorEnvelope | null = null;
    let softDefers = 0;
    let softRetries = 0;
    let softFinal: ChunkRunOutcome | null = null;

    for (let i = 0; i < 30; i += 1) {
      const out: ChunkRunOutcome = await Effect.runPromise(
        runEngineChunk({
          definition: alwaysSoftBlocked,
          day: DAY,
          runId: "soft-block-cap",
          cursor: softCursor,
          partStore: softStore,
          transports: { adapters: new Map([["http", okHttp]]) },
          now: () => 10_000 + i * 60_000,
          sleep: () => Effect.void,
        }),
      );

      if (ChunkRunOutcome.$is("Defer")(out)) {
        softDefers += 1;
        softCursor = out.cursor;
        continue;
      }

      if (ChunkRunOutcome.$is("RetryLater")(out)) {
        softRetries += 1;
        softCursor = out.cursor;
        continue;
      }

      softFinal = out;
      break;
    }

    expect(softFinal !== null && ChunkRunOutcome.$is("Failed")(softFinal)).toBe(true);
    expect(softRetries).toBe(ENGINE_LIMITS.maxRetryLaterAttempts - 1);
    expect(softDefers).toBe(
      ENGINE_LIMITS.maxRetryLaterAttempts * (ENGINE_LIMITS.maxAttemptsPerPage - 1),
    );
    expect(softCalls).toBe(ENGINE_LIMITS.maxRetryLaterAttempts * ENGINE_LIMITS.maxAttemptsPerPage);

    let driftCalls = 0;

    const alwaysDrifting = makeSimpleSource({
      read: () => {
        driftCalls += 1;

        return {
          retryable: { kind: "census-drift", reason: "Total changed mid-crawl (1615 -> 1616)" },
        };
      },
    });

    const driftStore = createInMemoryPartStore();
    let driftCursor: EngineCursorEnvelope | null = null;
    let driftRetries = 0;
    let driftFinal: ChunkRunOutcome | null = null;

    for (let i = 0; i < 10; i += 1) {
      const out: ChunkRunOutcome = await Effect.runPromise(
        runEngineChunk({
          definition: alwaysDrifting,
          day: DAY,
          runId: "drift-cap",
          cursor: driftCursor,
          partStore: driftStore,
          transports: { adapters: new Map([["http", okHttp]]) },
          now: () => 10_000 + i * 60_000,
          sleep: () => Effect.void,
        }),
      );

      if (ChunkRunOutcome.$is("RetryLater")(out)) {
        driftRetries += 1;
        driftCursor = out.cursor;
        continue;
      }

      driftFinal = out;
      break;
    }

    expect(driftFinal !== null && ChunkRunOutcome.$is("Failed")(driftFinal)).toBe(true);
    expect(driftRetries).toBe(ENGINE_LIMITS.maxRetryLaterAttempts - 1);
    expect(driftCalls).toBe(ENGINE_LIMITS.maxRetryLaterAttempts);
  });

  test("never publishes a partial yard if a Failed census-drift cursor is resumed (yard-scoped and unscoped)", async () => {
    for (const includeYardCode of [true, false] as const) {
      const store = createInMemoryPartStore();
      let page1Reads = 0;
      let page2Reads = 0;

      const makeDriftPage = (key: string, url: string): PageRequest =>
        includeYardCode
          ? {
              key,
              kind: "listing",
              url,
              expectedMime: "application/json",
              yardCode: YARD.code,
            }
          : {
              key,
              kind: "listing",
              url,
              expectedMime: "application/json",
            };

      const driftingTwoPageSource = makeSimpleSource({
        start: () => ({
          pages: [
            makeDriftPage("p1", "https://yard.example/p1"),
            makeDriftPage("p2", "https://yard.example/p2"),
          ],
          initialState: undefined,
        }),
        read: (page) => {
          if (page.key === "p1") {
            page1Reads += 1;

            return {
              cars: [
                {
                  yardCode: YARD.code,
                  identityKey: "id-1",
                  row: { vin: "1HGCM82633A100001", stock: "S1" },
                },
                {
                  yardCode: YARD.code,
                  identityKey: "id-2",
                  row: { vin: "1HGCM82633A100002", stock: "S2" },
                },
              ],
            };
          }

          page2Reads += 1;

          return {
            retryable: { kind: "census-drift", reason: "Total changed mid-crawl (1615 -> 1616)" },
          };
        },
      });

      const okHttp = createHttpTransportAdapter(
        async () =>
          new Response("{}", {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      );

      let cursor: EngineCursorEnvelope | null = null;
      let failedOut: ChunkRunOutcome | null = null;
      let retries = 0;

      for (let i = 0; i < 10; i += 1) {
        const out: ChunkRunOutcome = await Effect.runPromise(
          runEngineChunk({
            definition: driftingTwoPageSource,
            day: DAY,
            runId: `drift-resume-${String(includeYardCode)}`,
            cursor,
            partStore: store,
            transports: { adapters: new Map([["http", okHttp]]) },
            now: () => 10_000 + i * 60_000,
            sleep: () => Effect.void,
          }),
        );

        if (ChunkRunOutcome.$is("RetryLater")(out)) {
          retries += 1;
          cursor = out.cursor;
          continue;
        }

        failedOut = out;
        break;
      }

      expect(retries).toBe(ENGINE_LIMITS.maxRetryLaterAttempts - 1);
      expect(failedOut !== null && ChunkRunOutcome.$is("Failed")(failedOut)).toBe(true);
      expect(page1Reads).toBe(ENGINE_LIMITS.maxRetryLaterAttempts);
      expect(page2Reads).toBe(ENGINE_LIMITS.maxRetryLaterAttempts);

      if (failedOut === null || !ChunkRunOutcome.$is("Failed")(failedOut)) return;

      const resumed = await Effect.runPromise(
        runEngineChunk({
          definition: driftingTwoPageSource,
          day: DAY,
          runId: `drift-resume-${String(includeYardCode)}`,
          cursor: failedOut.cursor,
          partStore: store,
          transports: { adapters: new Map([["http", okHttp]]) },
          now: () => 900_000,
          sleep: () => Effect.void,
        }),
      );

      expect(ChunkRunOutcome.$is("Failed")(resumed)).toBe(true);

      if (ChunkRunOutcome.$is("Failed")(resumed)) {
        for (const outcome of resumed.outcomes) {
          expect(VerifiedYardOutcomes.$is("AcceptedYard")(outcome)).toBe(false);
        }
      }
    }
  });
});

describe("transient origin errors", () => {
  const run = async (statuses: readonly number[]) => {
    let sends = 0;

    const http = createHttpTransportAdapter(async () => {
      const status = statuses[sends++] ?? statuses.at(-1) ?? 200;

      return new Response("{}", { status, headers: { "content-type": "application/json" } });
    });

    const limits = await Effect.runPromise(
      EngineLimits.resolve({ spacingMs: documentedOverride(0, "Test without pacing delay.") }),
    );

    const result = await Effect.runPromise(
      Effect.result(
        EngineTransport.executePage({
          site: { baseUrl: "https://yard.example", platform: "test", transport: "http" },
          page: {
            key: "r1",
            kind: "listing",
            url: "https://yard.example/cars",
            expectedMime: "application/json",
          },
          limits,
          transports: { adapters: new Map([["http", http]]) },
          session: createChunkTransportSession(1_000),
          now: () => 1_000,
          sleep: () => Effect.void,
        }),
      ),
    );

    return { result, sends, maxRetries: limits.maxRetries };
  };

  test.each([500, 520, 521, 522, 523, 524])("retries HTTP %i", async (status) => {
    const { result, sends } = await run([status, 200]);

    expect(Result.isSuccess(result)).toBe(true);
    expect(sends).toBe(2);
  });

  test("fails once the retry budget is spent", async () => {
    const { result, sends, maxRetries } = await run([522]);

    expect(Result.isFailure(result)).toBe(true);
    expect(sends).toBe(maxRetries + 1);
  });
});

describe("sustained 52x on shared lanes", () => {
  test("the VinPlus lane postpones a 522 without resending", async () => {
    const definition = PIPES_SOURCE;
    let sends = 0;

    const http = createHttpTransportAdapter(async () => {
      sends += 1;

      return new Response("timed out", { status: 522 });
    });

    const outcome = await Effect.runPromise(
      runEngineChunk({
        definition,
        day: "2027-01-02",
        runId: `shared-522-${definition.source}`,
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: { adapters: new Map([[definition.site.transport, http]]) },
        now: () => 1_700_000_000_000,
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("Defer")(outcome)).toBe(true);
    expect(sends).toBe(1);
  });
});

describe("UTC midnight cursor carryover (maxCarryoverDays)", () => {
  const makeTwoPageSource = () =>
    makeSimpleSource({
      site: {
        baseUrl: "https://yard.example",
        platform: "test",
        transport: "http",
        limits: {
          spacingMs: documentedOverride(0, "Offline unit test without network spacing."),
          maxPagesPerChunk: documentedOverride(1, "Force 2-chunk multi-page crawl in test."),
        },
      },
      start: () => ({
        pages: [
          {
            key: "p1",
            kind: "listing",
            url: "https://yard.example/page-1",
            expectedMime: "application/json",
            yardCode: YARD.code,
          },
          {
            key: "p2",
            kind: "listing",
            url: "https://yard.example/page-2",
            expectedMime: "application/json",
            yardCode: YARD.code,
          },
        ],
        initialState: undefined,
      }),
    });

  test("resumes yesterday's cursor within maxCarryoverDays=1 without refetching page 1, and discards 2-day-old or expired cursors", async () => {
    const yesterdayDay: IngestionDay = "2027-01-04";
    const todayDay: IngestionDay = "2027-01-05";
    const twoDaysLater: IngestionDay = "2027-01-06";
    const startedAtMs = Date.parse("2027-01-04T23:50:00Z");
    const afterMidnightMs = Date.parse("2027-01-05T00:05:00Z");
    const expiredMs = startedAtMs + 24 * 60 * 60 * 1_000 + 60_000;

    const requestedUrls: string[] = [];

    const http = createHttpTransportAdapter(async (input) => {
      const url = input instanceof Request ? input.url : String(input);
      requestedUrls.push(url);

      if (url.endsWith("/page-1")) {
        return new Response(JSON.stringify({ cars: [{ vin: "1HGCM82633A100001" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }

      return new Response(JSON.stringify({ cars: [{ vin: "1HGCM82633A100002" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const store = createInMemoryPartStore();
    const def = makeTwoPageSource();
    const transports = { adapters: new Map([["http" as const, http]]) };

    // Chunk 1 on yesterday (23:50Z): fetches page 1 and pauses.
    const chunk1 = await Effect.runPromise(
      runEngineChunk({
        definition: def,
        day: yesterdayDay,
        runId: "run-midnight-1",
        cursor: null,
        partStore: store,
        transports,
        maxCarryoverDays: 1,
        now: () => startedAtMs,
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("Continue")(chunk1)).toBe(true);

    if (!ChunkRunOutcome.$is("Continue")(chunk1)) throw new Error("Expected Continue");

    expect(chunk1.cursor.day).toBe(yesterdayDay);
    expect(requestedUrls).toEqual(["https://yard.example/page-1"]);

    // 1. 2-day-old cursor on day+2 (maxCarryoverDays=1) is discarded and restarts from page 1.
    const staleUrls: string[] = [];

    const staleHttp = createHttpTransportAdapter(async (input) => {
      const url = input instanceof Request ? input.url : String(input);
      staleUrls.push(url);

      return new Response(JSON.stringify({ cars: [{ vin: "1HGCM82633A100001" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const staleAttempt = await Effect.runPromise(
      runEngineChunk({
        definition: def,
        day: twoDaysLater,
        runId: "run-midnight-1",
        cursor: chunk1.cursor,
        partStore: store,
        transports: { adapters: new Map([["http" as const, staleHttp]]) },
        maxCarryoverDays: 1,
        now: () => afterMidnightMs,
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("Continue")(staleAttempt)).toBe(true);
    expect(staleAttempt.diagnostics.warnings.some((w) => w.includes("discarded"))).toBe(true);
    expect(staleUrls).toEqual(["https://yard.example/page-1"]);

    // 2. Expired (>24h) cursor on today restarts fresh on todayDay.
    const expiredUrls: string[] = [];

    const expiredHttp = createHttpTransportAdapter(async (input) => {
      const url = input instanceof Request ? input.url : String(input);
      expiredUrls.push(url);

      return new Response(JSON.stringify({ cars: [{ vin: "1HGCM82633A100001" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const expiredAttempt = await Effect.runPromise(
      runEngineChunk({
        definition: def,
        day: todayDay,
        runId: "run-midnight-1",
        cursor: chunk1.cursor,
        partStore: store,
        transports: { adapters: new Map([["http" as const, expiredHttp]]) },
        maxCarryoverDays: 1,
        now: () => expiredMs,
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("Continue")(expiredAttempt)).toBe(true);

    if (ChunkRunOutcome.$is("Continue")(expiredAttempt)) {
      expect(expiredAttempt.cursor.day).toBe(todayDay);
    }

    expect(expiredAttempt.diagnostics.restartedFromExpiry).toBe(true);
    expect(expiredUrls).toEqual(["https://yard.example/page-1"]);

    // 3. Valid 1-day carryover within 24h resumes cleanly without re-fetching page 1!
    const chunk2 = await Effect.runPromise(
      runEngineChunk({
        definition: def,
        day: todayDay,
        runId: "run-midnight-1",
        cursor: chunk1.cursor,
        partStore: store,
        transports,
        maxCarryoverDays: 1,
        now: () => afterMidnightMs,
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(chunk2)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(chunk2)) throw new Error("Expected Complete");

    expect(requestedUrls).toEqual(["https://yard.example/page-1", "https://yard.example/page-2"]);
    expect(chunk2.counts.accepted).toBe(2);
    expect(chunk2.cursor.day).toBe(yesterdayDay);
    expect(chunk2.vehicleParts.length).toBeGreaterThanOrEqual(1);
    expect(
      chunk2.vehicleParts.every((p) =>
        p.key.startsWith(`engine-progress/v1/${yesterdayDay}/calton/run-midnight-1/`),
      ),
    ).toBe(true);
    expect(
      chunk2.cursor.cursorKey.startsWith(
        `engine-progress/v1/${yesterdayDay}/calton/run-midnight-1/`,
      ),
    ).toBe(true);
  });
});
