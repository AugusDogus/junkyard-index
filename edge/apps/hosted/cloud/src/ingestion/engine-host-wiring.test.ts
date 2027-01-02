import { createHash } from "node:crypto";
import { PgliteClient } from "@effect/sql-pglite";
import { publishSourceCensus } from "../publication/source.ts";
import {
  PageBody,
  VehicleResult,
  YardService,
  documentedOverride,
  inventoryVinWithCheckDigit,
  pageContacts,
  type IngestionDay as EngineIngestionDay,
  type SourceDefinition,
  type YardDefinition,
} from "@junkyard-index/crawlers/engine/public";
import { formatUtcMonth } from "@junkyard-index/crawlers/engine/photo-mirror";
import {
  EngineTransport,
  TransportFailure,
  createChunkTransportSession,
  type TransportAdapter,
  type TransportRawResponse,
} from "@junkyard-index/crawlers/engine/transport";
import { ENGINE_LIMITS, EngineLimits } from "@junkyard-index/crawlers/engine/limits";
import { VINPLUS_API } from "@junkyard-index/crawlers/platforms/vinplus";
import { JACKSUSED_SOURCE } from "@junkyard-index/crawlers/sources/jacksused";
import { JOLIET_SOURCE } from "@junkyard-index/crawlers/sources/joliet";
import { addPackedSearchCards } from "@junkyard-index/search/packed-card";
import { describe, expect, spyOn, test } from "bun:test";
import { Effect, Layer, Result, Schema } from "effect";
import { HttpServerRequest } from "effect/http";
import { SqlClient } from "effect/sql";
import {
  storeMirroredPhoto,
  storeMirroredPhotoPath,
  type DonorPhotoWriter,
} from "../photos/donor-photo-write.ts";
import { preservedPhotoResponse, type DonorPhotoReader } from "../photos/photo-response.ts";
import { createAcceptedCensusBaseline } from "../migrations/accepted-census-baseline.ts";
import { createCrawlerPublication } from "../migrations/crawler-publication.ts";
import { createYardPoints } from "@junkyard-index/search/yard-point";
import { verifyFromYardPoints } from "../migrations/verify-from-yard-points.ts";
import { createDefaultCountReceipt } from "../migrations/default-count-receipt.ts";
import {
  addLegacyInventoryPaths,
  createDirectorySitemaps,
} from "../migrations/directory-sitemap.ts";
import { createIngestionSourceDay } from "../migrations/ingestion-source-day.ts";
import { addIngestionSourceDayFailedAttempts } from "../migrations/ingestion-source-day-failed-attempts.ts";
import { createInventory } from "../migrations/inventory.ts";
import { createReconciliations } from "../migrations/inventory-reconciliation.ts";
import { createNativeYardDirectory } from "../migrations/native-yard-directory.ts";
import { addPublicationClock } from "../migrations/publication-clock.ts";
import { createSearch } from "../migrations/search.ts";
import { addVehicleSpecFilters } from "../migrations/search-vehicle-specs.ts";
import { addYardLastSeenAt } from "../migrations/yard-last-seen-at.ts";
import { createSearchVisibility } from "../migrations/search-visibility.ts";
import { createSourceCensus } from "../migrations/source-census.ts";
import { createSourcePause } from "../migrations/source-pause.ts";
import { createVehicleObservation } from "../migrations/vehicle-observation.ts";
import { seedGenesismetalrecyclingCensusBaseline } from "../migrations/genesismetalrecycling-census-baseline.ts";
import { seedPaulthinCensusBaseline } from "../migrations/paulthin-census-baseline.ts";
import { seedUpickitazCensusBaseline } from "../migrations/upickitaz-census-baseline.ts";
import { seedUpullitneCensusBaseline } from "../migrations/upullitne-census-baseline.ts";
import { seedWangelinspartsCensusBaseline } from "../migrations/wangelinsparts-census-baseline.ts";
import { createYardPageContexts } from "../migrations/yard-page-context.ts";
import { seedSourceCensusBaseline } from "../publication/baseline.ts";
import type { CensusVehicle, CensusYard } from "../publication/contracts.ts";
import { reconcileYardInventory } from "../publication/reconcile-yard.ts";
import {
  runSourceDailyIngestion,
  type ProgressCheckpointStore,
  type YardContactNotice,
} from "./census-driver.ts";
import { IngestionDay, UNPLACED_LOCATION, type SourceRunOutcome } from "./contracts.ts";
import { listSourceDays } from "./day-store.ts";
import {
  loadEnginePriorRunSnapshot,
  MAX_WORKER_ENGINE_PRIOR_VEHICLES,
} from "./engine-prior-run.ts";
import {
  createEngineTransportRegistry,
  createHostEnginePhotoMirror,
  createR2EnginePartStore,
  createRemoteEngineFetchAdapter,
  createUnifiedEngineChunkRunner,
  getUnifiedEngineSource,
  isUnifiedEngineLiveSource,
  registerEngineSource,
  resolveHostEnginePhotoMirror,
  validateHostEnginePhotoMirrorConfig,
  UNIFIED_ENGINE_LIVE_SOURCES,
} from "./engine-runner.ts";
import {
  clearProgressCheckpoint,
  readProgressCheckpoint,
  storeProgressCheckpoint,
  type HandoffBucket,
} from "./handoff-store.ts";
import {
  canClaimSharedOriginGroup,
  CHECKPOINT_RESUME_ERROR,
  classifyIngestionFailure,
  dueSources,
  isCheckpointResumeError,
  isRateLimitCooldownError,
  refusalRetryDelayMs,
  retryDelayMsForDay,
  sharedOriginConcurrencyLimit,
} from "./schedule.ts";
import { createSourceProgressStore, runDuePass } from "../ingestion-worker.ts";
import { isWorkerHttpSource } from "./worker-http-sources.ts";
import { ConfigProvider } from "effect";
import { useIngestionTestClock } from "./ingestion-clock-test-fixtures.ts";

const NOW_MS = useIngestionTestClock();
const DAY = Schema.decodeUnknownSync(IngestionDay)(new Date(NOW_MS).toISOString().slice(0, 10));

// SAFETY: DAY is schema-validated against /^\d{4}-\d{2}-\d{2}$/u.
const ENGINE_DAY = DAY as EngineIngestionDay;

const PRIOR_PUBLISHED_AT = NOW_MS - 36 * 60 * 60 * 1000;

interface MemoryBucketHandle {
  readonly bucket: HandoffBucket;
  readonly store: Map<string, Uint8Array>;
  readonly keys: () => string[];
}

function createMemoryR2Bucket(): MemoryBucketHandle {
  const store = new Map<string, Uint8Array>();

  const bucket: HandoffBucket = {
    put: (key, value) =>
      Effect.sync(() => {
        const bytes = Schema.is(Schema.String)(value)
          ? new TextEncoder().encode(value)
          : new Uint8Array(value);

        store.set(key, bytes);
      }),
    get: (key) =>
      Effect.sync(() => {
        const bytes = store.get(key);

        if (bytes === undefined) return null;

        const copy = new Uint8Array(bytes);

        return {
          text: () => Effect.succeed(new TextDecoder().decode(copy)),
          arrayBuffer: () =>
            Effect.succeed(copy.buffer.slice(copy.byteOffset, copy.byteOffset + copy.byteLength)),
        };
      }),
    delete: (keys) =>
      Effect.sync(() => {
        const list = Schema.is(Schema.String)(keys) ? [keys] : keys;

        for (const k of list) store.delete(k);
      }),
    list: (options) =>
      Effect.sync(() => {
        const prefix = options?.prefix ?? "";

        const objects = [...store.keys()]
          .filter((key) => key.startsWith(prefix))
          .sort()
          .map((key) => ({ key }));

        return { objects, truncated: false };
      }),
  };

  return {
    bucket,
    store,
    keys: () => [...store.keys()].sort(),
  };
}

function createProgressStore(bucket: HandoffBucket): ProgressCheckpointStore {
  return {
    load: (day, source) => readProgressCheckpoint(bucket, day, source),
    save: (checkpoint) =>
      storeProgressCheckpoint(bucket, checkpoint).pipe(
        Effect.as(true),
        Effect.catchCause(() => Effect.succeed(false)),
      ),
    clear: (day, source, options) =>
      clearProgressCheckpoint(bucket, day, source, options).pipe(Effect.ignore),
  };
}

const setupSchema = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE effect_sql_migrations(migration_id integer PRIMARY KEY)`;
  yield* sql`INSERT INTO effect_sql_migrations SELECT generate_series(1, 40)`;
  yield* createInventory;
  yield* createSearch;
  yield* addVehicleSpecFilters;
  yield* addYardLastSeenAt;
  yield* addPackedSearchCards;
  yield* createDefaultCountReceipt;
  yield* createYardPoints;
  yield* verifyFromYardPoints;
  yield* createDirectorySitemaps;
  yield* addLegacyInventoryPaths;
  yield* createYardPageContexts;
  yield* createNativeYardDirectory;
  yield* createReconciliations;
  yield* createCrawlerPublication;
  yield* createVehicleObservation;
  yield* createSourceCensus;
  yield* createAcceptedCensusBaseline;
  yield* createSearchVisibility;
  yield* createSourcePause;
  yield* createIngestionSourceDay;
  yield* addIngestionSourceDayFailedAttempts;
  yield* addPublicationClock;
  yield* sql`INSERT INTO inventory.publication_bootstrap(singleton, sha256, index_version, baselines, departures, patterns)
    VALUES(true, repeat('0', 64), 1, 0, 0, 0)`;
  yield* sql`INSERT INTO inventory.source_pause(singleton, captured_at, owner_paused, flag_paused, authority)
    VALUES(true, 1000, '[]'::jsonb, '[]'::jsonb, 'native')`;
});

const seedYardWithVehicles = Effect.fnUntraced(function* (params: {
  readonly yard: CensusYard;
  readonly vehicles: readonly CensusVehicle[];
  readonly priorPublishedAt?: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  const publishedAt = params.priorPublishedAt ?? PRIOR_PUBLISHED_AT;

  yield* sql.withTransaction(
    reconcileYardInventory(
      {
        yards: [params.yard],
        vehicles: [...params.vehicles],
        observedVins: params.vehicles.map((v) => v.vin),
      },
      publishedAt,
      {
        source: params.yard.source,
        code: params.yard.code,
        keepsOwner: () => false,
      },
    ),
  );
});

function makeValidVin(prefix: string, index: number): string {
  // Valid 17-char alphanumeric VIN without I/O/Q.
  const cleanPrefix = prefix.toUpperCase().replace(/[^A-HJ-NPR-Z0-9]/gu, "A");
  const serial = String(index).padStart(17 - cleanPrefix.length, "0");

  return `${cleanPrefix}${serial}`.slice(0, 17);
}

interface TestYardPair {
  readonly def: YardDefinition;
  readonly census: CensusYard;
}

function makeTestYard(source: CensusYard["source"], code: string, name: string): TestYardPair {
  const def: YardDefinition = {
    code,
    name,
    operator: name,
    address: "100 Main St",
    city: "Joliet",
    state: "IL",
    stateName: "Illinois",
    postalCode: "60433",
    lat: 41.5224678,
    lng: -88.0560742,
    websiteUrl: "https://example.test/inventory",
    phone: "815-723-3011",
    email: null,
    service: YardService.resolve(source, code),
    initialMinimumCount: 1,
  };

  const census: CensusYard = {
    source,
    code,
    name,
    operator: name,
    address: def.address,
    city: def.city,
    state: def.state,
    postalCode: def.postalCode,
    lat: def.lat,
    lng: def.lng,
    websiteUrl: def.websiteUrl,
    phone: def.phone,
    email: def.email,
  };

  return { def, census };
}

function makeTestVehicle(
  source: CensusVehicle["source"],
  yard: CensusYard,
  vin: string,
  index: number,
  overrides?: Partial<CensusVehicle>,
): CensusVehicle {
  return {
    source,
    vin,
    year: 2016,
    make: "Ford",
    model: "Focus",
    color: "Blue",
    stockNumber: `STK${String(index).padStart(6, "0")}`,
    imageUrl: null,
    availableDate: DAY,
    locationCode: yard.code,
    locationName: yard.name,
    locationCity: yard.city,
    state: "Illinois",
    stateAbbr: yard.state,
    lat: yard.lat ?? 41.52,
    lng: yard.lng ?? -88.05,
    section: null,
    row: "12",
    space: null,
    detailsUrl: yard.websiteUrl,
    partsUrl: null,
    pricesUrl: null,
    engine: null,
    trim: null,
    transmission: null,
    ...overrides,
  };
}

const DemoRowSchema = Schema.Struct({
  vin: Schema.String,
  year: Schema.Int,
  make: Schema.String,
  model: Schema.String,
  stock: Schema.String,
  color: Schema.NullOr(Schema.String),
  availableDate: Schema.NullOr(Schema.String),
});

type DemoRow = typeof DemoRowSchema.Type;

const DemoRowsJson = Schema.fromJsonString(Schema.Array(DemoRowSchema));

const DemoPageJson = Schema.fromJsonString(
  Schema.Struct({
    rows: Schema.Array(DemoRowSchema),
    nextUrl: Schema.optionalKey(Schema.String),
    nextKey: Schema.optionalKey(Schema.String),
  }),
);

const DemoRejectedPageJson = Schema.fromJsonString(
  Schema.Struct({
    rows: Schema.Array(DemoRowSchema),
    rejectedCount: Schema.Int,
  }),
);

const EngineFetchPayloadJson = Schema.fromJsonString(
  Schema.Struct({
    transport: Schema.String,
    sessionId: Schema.optionalKey(Schema.String),
    url: Schema.String,
    body: Schema.optionalKey(Schema.String),
    headers: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    maxBodyBytes: Schema.optionalKey(Schema.Int),
    followRedirects: Schema.optionalKey(Schema.Boolean),
    allowCrossHostRedirect: Schema.optionalKey(Schema.Boolean),
    allowedStatuses: Schema.optionalKey(Schema.Array(Schema.Int)),
    binaryBody: Schema.optionalKey(Schema.Boolean),
  }),
);

const ChunkSourcePayloadJson = Schema.fromJsonString(
  Schema.Struct({
    source: Schema.String,
  }),
);

describe("UNIFIED_ENGINE_LIVE_SOURCES routing allowlist", () => {
  test("enables all verified HTTP and proxy cutover sources (including acepickapart, paulthin, upullitne, and the dormant owner-paused alsauto) while keeping held-back proxy and Category B sources on legacy", () => {
    expect(new Set(UNIFIED_ENGINE_LIVE_SOURCES).size).toBe(UNIFIED_ENGINE_LIVE_SOURCES.length);

    const httpCount = UNIFIED_ENGINE_LIVE_SOURCES.filter(
      (s) => getUnifiedEngineSource(s)?.transport === "http",
    ).length;

    const proxyCount = UNIFIED_ENGINE_LIVE_SOURCES.filter(
      (s) => getUnifiedEngineSource(s)?.transport === "proxy",
    ).length;

    expect(proxyCount).toBe(11);
    expect(httpCount).toBe(UNIFIED_ENGINE_LIVE_SOURCES.length - proxyCount);
    expect(isUnifiedEngineLiveSource("acepickapart")).toBe(true);
    expect(getUnifiedEngineSource("acepickapart")?.transport).toBe("http");
    expect(isUnifiedEngineLiveSource("paulthin")).toBe(true);
    expect(getUnifiedEngineSource("paulthin")?.transport).toBe("http");
    expect(isUnifiedEngineLiveSource("upullitne")).toBe(true);
    expect(getUnifiedEngineSource("upullitne")?.transport).toBe("http");
    expect(isUnifiedEngineLiveSource("upickitaz")).toBe(true);
    expect(getUnifiedEngineSource("upickitaz")?.transport).toBe("http");
    expect(isUnifiedEngineLiveSource("genesismetalrecycling")).toBe(true);
    expect(getUnifiedEngineSource("genesismetalrecycling")?.transport).toBe("http");
    expect(isUnifiedEngineLiveSource("wangelinsparts")).toBe(true);
    expect(getUnifiedEngineSource("wangelinsparts")?.transport).toBe("http");
    expect(isUnifiedEngineLiveSource("alsauto")).toBe(true);
    expect(getUnifiedEngineSource("alsauto")?.transport).toBe("proxy");

    for (const source of UNIFIED_ENGINE_LIVE_SOURCES) {
      expect(isUnifiedEngineLiveSource(source)).toBe(true);
      const registered = getUnifiedEngineSource(source);
      expect(registered).not.toBeNull();

      if (registered === null) throw new Error(`Expected ${source} in registry.`);

      expect(registered.source).toBe(source);

      // Every live HTTP source must be Worker-HTTP eligible, and every live proxy
      // source must be Container-routed so lane allocation matches transport wiring.
      if (registered.transport === "http") {
        expect(isWorkerHttpSource(source)).toBe(true);
      } else {
        expect(registered.transport).toBe("proxy");
        expect(isWorkerHttpSource(source)).toBe(false);
      }
    }

    const heldBackProxySources = ["chaz", "allied", "northwest"] as const;

    for (const source of heldBackProxySources) {
      expect(isUnifiedEngineLiveSource(source)).toBe(false);
      expect(getUnifiedEngineSource(source)).toBeNull();
    }

    const categoryBDeferred = [
      "thoroldauto",
      "bigd",
      "pyp",
      "upullitdavie",
      "vanderhaags",
      "autorecycler",
      "hollanderstores",
      "pullapart",
      "row52",
      "chesterfield",
      "utpap",
      "jacksused",
      "vinplus",
      "gopullit",
      "pullnsave",
      "tearapart",
      "wrenchapart",
      "beavers",
      "six03",
      "citymotors",
      "weberbrothers",
    ] as const;

    for (const source of categoryBDeferred) {
      expect(isUnifiedEngineLiveSource(source)).toBe(false);
      expect(getUnifiedEngineSource(source)).toBeNull();
    }
  });
});

describe("R2 EnginePartStore and transport adapters", () => {
  test("namespaces R2 parts under engine-parts/{day}/{source}/{runId}/ and cleans up", async () => {
    const r2 = createMemoryR2Bucket();

    const store = createR2EnginePartStore(r2.bucket, {
      source: "joliet",
      day: ENGINE_DAY,
      runId: "run-123",
    });

    const payload = new Uint8Array([1, 2, 3, 4]);

    await Effect.runPromise(
      store.putBytes(
        `engine-progress/v1/${DAY}/joliet/run-123/cursor-abcdef123456.json.gz`,
        payload,
      ),
    );

    expect(r2.keys()).toEqual([`engine-parts/${DAY}/joliet/run-123/cursor-abcdef123456.json.gz`]);

    const loaded = await Effect.runPromise(
      store.getBytes(`engine-progress/v1/${DAY}/joliet/run-123/cursor-abcdef123456.json.gz`),
    );

    expect(loaded).toEqual(payload);

    await Effect.runPromise(store.cleanup());
    expect(r2.keys()).toEqual([]);
  });

  test("remote engine fetch adapter forwards transport payload, maps wire responses/failures, defers on 404/503, and pauses on <1000ms budget", async () => {
    const adapter = createRemoteEngineFetchAdapter(
      "proxy",
      (body) => {
        const parsed = Schema.decodeUnknownSync(EngineFetchPayloadJson)(body);
        expect(parsed.transport).toBe("proxy");
        expect(parsed.sessionId).toBe("sticky99");

        if (parsed.url.endsWith("/fail")) {
          return Effect.succeed({
            status: 200,
            text: JSON.stringify({
              ok: false,
              failureKind: "truncated",
              url: parsed.url,
              detail: "Body exceeded cap.",
            }),
          });
        }

        if (parsed.url.endsWith("/rollout-404")) {
          return Effect.succeed({
            status: 404,
            text: "Not Found",
          });
        }

        return Effect.succeed({
          status: 200,
          text: JSON.stringify({
            ok: true,
            status: 200,
            finalUrl: parsed.url,
            headers: { "content-type": "application/json", "cf-cache-status": "DYNAMIC" },
            setCookies: ["tok=1; Path=/"],
            body: '{"cars":[]}',
            bytes: 11,
          }),
        });
      },
      { sessionId: "sticky99" },
    );

    const okRes = await Effect.runPromise(
      adapter.send({
        url: "https://yard.test/api",
        method: "GET",
        headers: {},
        timeoutMs: 5_000,
        maxBodyBytes: 2048,
        signal: new AbortController().signal,
      }),
    );

    expect(okRes.status).toBe(200);
    expect(okRes.headers["cf-cache-status"]).toBe("DYNAMIC");
    expect(okRes.setCookies).toEqual(["tok=1; Path=/"]);

    const failRes = await Effect.runPromise(
      adapter
        .send({
          url: "https://yard.test/fail",
          method: "GET",
          headers: {},
          timeoutMs: 5_000,
          maxBodyBytes: 2048,
          signal: new AbortController().signal,
        })
        .pipe(Effect.result),
    );

    expect(Result.isFailure(failRes)).toBe(true);

    if (Result.isFailure(failRes)) {
      expect(TransportFailure.$is("TruncatedBody")(failRes.failure)).toBe(true);
    }

    // Rollout 404 / container unavailable maps to RateLimited deferral (65s), never immediate yard failure.
    const rollout404 = await Effect.runPromise(
      adapter
        .send({
          url: "https://yard.test/rollout-404",
          method: "GET",
          headers: {},
          timeoutMs: 5_000,
          maxBodyBytes: 2048,
          signal: new AbortController().signal,
        })
        .pipe(Effect.result),
    );

    expect(Result.isFailure(rollout404)).toBe(true);

    if (Result.isFailure(rollout404)) {
      expect(TransportFailure.$is("RateLimited")(rollout404.failure)).toBe(true);
    }

    // Sub-second remaining chunk budget (<1000 ms) maps to ChunkWallBudgetExceeded -> clean Continue.
    const subSecond = await Effect.runPromise(
      adapter
        .send({
          url: "https://yard.test/api",
          method: "GET",
          headers: {},
          timeoutMs: 700,
          maxBodyBytes: 2048,
          signal: new AbortController().signal,
        })
        .pipe(Effect.result),
    );

    expect(Result.isFailure(subSecond)).toBe(true);

    if (Result.isFailure(subSecond)) {
      expect(TransportFailure.$is("ChunkWallBudgetExceeded")(subSecond.failure)).toBe(true);
    }
  });
});

describe("Unified engine host wiring PGlite integration", () => {
  test("multi-chunk resume (Continue -> Defer -> Complete) persists cursor and R2 parts, preserves 0 failed_attempts, and publishes identically to single-chunk", async () => {
    const yard = makeTestYard("rustyhook", "rustyhook", "Rusty Hook Salvage");

    const priorVehicles = [
      makeTestVehicle("rustyhook", yard.census, makeValidVin("1RUSTY", 1), 1),
      makeTestVehicle("rustyhook", yard.census, makeValidVin("1RUSTY", 2), 2),
      makeTestVehicle("rustyhook", yard.census, makeValidVin("1RUSTY", 3), 3),
    ];

    const page1Row: DemoRow = {
      vin: makeValidVin("1RUSTY", 1),
      year: 2016,
      make: "Ford",
      model: "Focus",
      stock: "STK000001",
      color: "Blue",
      availableDate: DAY,
    };

    const page2Row: DemoRow = {
      vin: makeValidVin("1RUSTY", 2),
      year: 2017,
      make: "Honda",
      model: "Civic",
      stock: "STK000002",
      color: "Red",
      availableDate: DAY,
    };

    const page3Row: DemoRow = {
      vin: makeValidVin("1RUSTY", 4),
      year: 2019,
      make: "Toyota",
      model: "Camry",
      stock: "STK000004",
      color: "Silver",
      availableDate: DAY,
    };

    const makeDefinition = (maxPagesPerChunk: number): SourceDefinition<DemoRow> => ({
      source: "rustyhook",
      yards: { kind: "static", yards: [yard.def] },
      site: {
        baseUrl: "https://rustyhook.test",
        platform: "test-multi-page",
        transport: "http",
        limits: {
          spacingMs: documentedOverride(0, "Test fixture needs zero spacing."),
          maxPagesPerChunk: documentedOverride(
            maxPagesPerChunk,
            "Force multi-chunk boundary for resume test.",
          ),
        },
      },
      start: () => ({
        pages: [
          {
            key: "page-1",
            kind: "listing",
            url: "https://rustyhook.test/p1",
            expectedMime: "application/json",
            yardCode: yard.def.code,
          },
        ],
        initialState: undefined,
      }),
      read: (_page, body) => {
        const payload = Schema.decodeUnknownSync(DemoPageJson)(body.body);

        return {
          cars: payload.rows.map((row) => ({
            yardCode: yard.def.code,
            identityKey: row.vin,
            row,
          })),
          ...(payload.nextUrl && payload.nextKey
            ? {
                next: [
                  {
                    key: payload.nextKey,
                    kind: "listing" as const,
                    url: payload.nextUrl,
                    expectedMime: "application/json" as const,
                    yardCode: yard.def.code,
                  },
                ],
              }
            : undefined),
        };
      },
      toVehicle: (row, y) =>
        VehicleResult.accepted({
          source: "rustyhook",
          vin: row.vin,
          year: row.year,
          make: row.make,
          model: row.model,
          color: row.color,
          stockNumber: row.stock,
          imageUrl: null,
          availableDate: row.availableDate,
          locationCode: y.code,
          locationName: y.name,
          locationCity: y.city,
          state: y.stateName,
          stateAbbr: y.state,
          lat: y.lat ?? 41.52,
          lng: y.lng ?? -88.05,
          section: null,
          row: "A1",
          space: null,
          detailsUrl: y.websiteUrl,
          partsUrl: null,
          pricesUrl: null,
          engine: null,
          trim: null,
          transmission: null,
        }),
    });

    const pagesByUrl = new Map<string, string>([
      [
        "https://rustyhook.test/p1",
        JSON.stringify({
          rows: [page1Row],
          nextKey: "page-2",
          nextUrl: "https://rustyhook.test/p2",
        }),
      ],
      [
        "https://rustyhook.test/p2",
        JSON.stringify({
          rows: [page2Row],
          nextKey: "page-3",
          nextUrl: "https://rustyhook.test/p3",
        }),
      ],
      [
        "https://rustyhook.test/p3",
        JSON.stringify({
          rows: [page3Row],
        }),
      ],
    ]);

    // 1. Multi-chunk run: tick 1 Continue (soft deadline) -> tick 2 Defer (429) -> tick 3 Complete.
    const multiDb = PgliteClient.layer({});
    const multiR2 = createMemoryR2Bucket();
    let p2Attempts = 0;

    const multiAdapter: TransportAdapter = {
      kind: "http",
      name: "multi-test-http",
      send: (req) => {
        if (req.url === "https://rustyhook.test/p2" && p2Attempts === 0) {
          p2Attempts += 1;

          return Effect.succeed({
            status: 429,
            finalUrl: req.url,
            headers: { "retry-after": "120", "content-type": "text/plain" },
            body: "Rate limited",
            bytes: 12,
          } satisfies TransportRawResponse);
        }

        const body = pagesByUrl.get(req.url) ?? "";

        return Effect.succeed({
          status: 200,
          finalUrl: req.url,
          headers: { "content-type": "application/json" },
          body,
          bytes: Buffer.byteLength(body),
        } satisfies TransportRawResponse);
      },
    };

    const multiResult = await Effect.runPromise(
      Effect.gen(function* () {
        yield* setupSchema;
        yield* seedYardWithVehicles({ yard: yard.census, vehicles: priorVehicles });
        yield* seedSourceCensusBaseline({
          source: "rustyhook",
          runId: "seed-rustyhook",
          publishedAt: PRIOR_PUBLISHED_AT,
          accepted: priorVehicles.length,
          sha256: "a".repeat(64),
          yards: [{ code: yard.def.code, accepted: priorVehicles.length }],
        });

        const sql = yield* SqlClient.SqlClient;
        const dbLayer = Layer.succeed(SqlClient.SqlClient, sql);
        const progressStore = createProgressStore(multiR2.bucket);
        const registered = registerEngineSource(makeDefinition(1));

        const makeRunner = () =>
          createUnifiedEngineChunkRunner({
            registered,
            bucket: multiR2.bucket,
            transports: createEngineTransportRegistry({ httpAdapter: multiAdapter }),
            loadPriorRun: () =>
              loadEnginePriorRunSnapshot("rustyhook").pipe(Effect.provide(dbLayer)),
            sleep: () => Effect.void,
          });

        // Tick 1: Continue -> hits immediate soft deadline -> checkpoint saved, 0 failed_attempts.
        const tick1: SourceRunOutcome = yield* runSourceDailyIngestion({
          source: "rustyhook",
          day: DAY,
          runId: "run-tick-1",
          runner: makeRunner(),
          deadlineMs: NOW_MS - 1,
          progressStore,
        });

        const [dayAfterTick1] = yield* listSourceDays(DAY);
        const r2KeysAfterTick1 = multiR2.keys();

        // Advance past 15s resume delay in ingestion_source_day so tick 2 can claim immediately.
        yield* sql`UPDATE inventory.ingestion_source_day
          SET last_started_at = last_started_at - 60000, last_completed_at = last_completed_at - 60000
          WHERE source = 'rustyhook' AND day = ${DAY}::date`;

        // Tick 2: hits 429 on page 2 -> Defer -> checkpoint saved with cooldown, 0 failed_attempts.
        const tick2: SourceRunOutcome = yield* runSourceDailyIngestion({
          source: "rustyhook",
          day: DAY,
          runId: "run-tick-2",
          runner: makeRunner(),
          progressStore,
        });

        const [dayAfterTick2] = yield* listSourceDays(DAY);

        // Advance past 120s cooldown so tick 3 can claim immediately.
        yield* sql`UPDATE inventory.ingestion_source_day
          SET last_started_at = last_started_at - 300000, last_completed_at = last_completed_at - 300000
          WHERE source = 'rustyhook' AND day = ${DAY}::date`;

        // Tick 3: resumes from saved R2 cursor & parts -> Complete -> publishes cleanly!
        const tick3: SourceRunOutcome = yield* runSourceDailyIngestion({
          source: "rustyhook",
          day: DAY,
          runId: "run-tick-3",
          runner: makeRunner(),
          progressStore,
        });

        const r2KeysAfterPublish = multiR2.keys();

        const liveRows = yield* sql<{ vin: string; make: string; model: string }>`
          SELECT vin, make, model FROM inventory.vehicle
          WHERE source = 'rustyhook' AND missing_since_at IS NULL
          ORDER BY vin`;

        return {
          tick1,
          dayAfterTick1,
          r2KeysAfterTick1,
          tick2,
          dayAfterTick2,
          tick3,
          r2KeysAfterPublish,
          liveRows,
        };
      }).pipe(Effect.provide(multiDb)),
    );

    expect(multiResult.tick1.status).toBe("held");
    expect(multiResult.tick1.error).toBe(CHECKPOINT_RESUME_ERROR);
    expect(multiResult.dayAfterTick1?.failedAttempts).toBe(0);
    expect(
      multiResult.r2KeysAfterTick1.some((k) =>
        k.startsWith(`engine-parts/${DAY}/rustyhook/run-tick-1/`),
      ),
    ).toBe(true);

    expect(multiResult.tick2.status).toBe("held");
    expect(isCheckpointResumeError(multiResult.tick2.error ?? null)).toBe(true);
    expect(multiResult.dayAfterTick2?.failedAttempts).toBe(0);

    expect(multiResult.tick3.status).toBe("published");
    expect(multiResult.tick3.accepted).toBe(3);

    // All engine-parts/ and progress/ keys are cleaned up after publish.
    expect(
      multiResult.r2KeysAfterPublish.filter((k) => k.startsWith(`engine-parts/${DAY}/rustyhook/`)),
    ).toEqual([]);

    // 2. Single-chunk run: must publish identical live DB state.
    const singleDb = PgliteClient.layer({});
    const singleR2 = createMemoryR2Bucket();

    const singleAdapter: TransportAdapter = {
      kind: "http",
      name: "single-test-http",
      send: (req) => {
        const body = pagesByUrl.get(req.url) ?? "";

        return Effect.succeed({
          status: 200,
          finalUrl: req.url,
          headers: { "content-type": "application/json" },
          body,
          bytes: Buffer.byteLength(body),
        } satisfies TransportRawResponse);
      },
    };

    const singleRows = await Effect.runPromise(
      Effect.gen(function* () {
        yield* setupSchema;
        yield* seedYardWithVehicles({ yard: yard.census, vehicles: priorVehicles });
        yield* seedSourceCensusBaseline({
          source: "rustyhook",
          runId: "seed-rustyhook",
          publishedAt: PRIOR_PUBLISHED_AT,
          accepted: priorVehicles.length,
          sha256: "a".repeat(64),
          yards: [{ code: yard.def.code, accepted: priorVehicles.length }],
        });

        const sql = yield* SqlClient.SqlClient;
        const dbLayer = Layer.succeed(SqlClient.SqlClient, sql);

        const runner = createUnifiedEngineChunkRunner({
          registered: registerEngineSource(makeDefinition(10)),
          bucket: singleR2.bucket,
          transports: createEngineTransportRegistry({ httpAdapter: singleAdapter }),
          loadPriorRun: () => loadEnginePriorRunSnapshot("rustyhook").pipe(Effect.provide(dbLayer)),
          sleep: () => Effect.void,
        });

        const outcome = yield* runSourceDailyIngestion({
          source: "rustyhook",
          day: DAY,
          runId: "run-single-1",
          runner,
          progressStore: createProgressStore(singleR2.bucket),
        });

        expect(outcome.status).toBe("published");

        return yield* sql<{ vin: string; make: string; model: string }>`
          SELECT vin, make, model FROM inventory.vehicle
          WHERE source = 'rustyhook' AND missing_since_at IS NULL
          ORDER BY vin`;
      }).pipe(Effect.provide(singleDb)),
    );

    expect(multiResult.liveRows).toEqual(singleRows);
  }, 15_000);

  test("AcceptedYard publishes cleanly, KeptYard preserves prior inventory with 0 departures, and partial-yard keptVehicles preserve kept cars without false departures", async () => {
    const yardA = makeTestYard("rustyhook", "yard-a", "Yard A");
    const yardB = makeTestYard("rustyhook", "yard-b", "Yard B");

    const priorA = [
      makeTestVehicle("rustyhook", yardA.census, makeValidVin("1YARDA", 1), 1, {
        make: "Ford",
        model: "Focus",
      }),
      makeTestVehicle("rustyhook", yardA.census, makeValidVin("1YARDA", 2), 2, {
        make: "Ford",
        model: "Focus",
      }),
      makeTestVehicle("rustyhook", yardA.census, makeValidVin("1YARDA", 3), 3, {
        make: "Ford",
        model: "Focus",
      }),
      makeTestVehicle("rustyhook", yardA.census, makeValidVin("1YARDA", 4), 4, {
        make: "Ford",
        model: "Focus",
      }),
      makeTestVehicle("rustyhook", yardA.census, makeValidVin("1YARDA", 5), 5, {
        make: "Honda",
        model: "Civic",
      }),
    ];

    const priorB = [
      makeTestVehicle("rustyhook", yardB.census, makeValidVin("1YARDB", 1), 11),
      makeTestVehicle("rustyhook", yardB.census, makeValidVin("1YARDB", 2), 12),
    ];

    const definition: SourceDefinition<DemoRow> = {
      source: "rustyhook",
      yards: { kind: "static", yards: [yardA.def, yardB.def] },
      site: {
        baseUrl: "https://multi-yard.test",
        platform: "test-multi-yard",
        transport: "http",
        limits: {
          spacingMs: documentedOverride(0, "Test fixture needs zero spacing."),
        },
      },
      start: () => ({
        pages: [
          {
            key: "a-root",
            kind: "directory",
            url: "https://multi-yard.test/a/root",
            expectedMime: "application/json",
            yardCode: yardA.def.code,
          },
          {
            key: "b-root",
            kind: "owner-guard",
            url: "https://multi-yard.test/b/root",
            expectedMime: "application/json",
            yardCode: yardB.def.code,
          },
        ],
        initialState: undefined,
      }),
      read: (page, body) => {
        if (page.key === "a-root") {
          return {
            next: [
              {
                key: "a-ford",
                kind: "listing",
                url: "https://multi-yard.test/a/ford",
                expectedMime: "application/json",
                yardCode: yardA.def.code,
                slice: { key: "ford", make: "Ford", advertisedCount: 4 },
              },
              {
                key: "a-honda",
                kind: "listing",
                url: "https://multi-yard.test/a/honda",
                expectedMime: "application/json",
                yardCode: yardA.def.code,
                slice: { key: "honda", make: "Honda", advertisedCount: 1 },
              },
            ],
          };
        }

        if (page.key === "b-root") {
          return {
            yardGuardFailure: {
              yardCode: yardB.def.code,
              reason: "owner-or-config-changed",
              detail: "Yard B temporarily moved to maintenance page.",
            },
          };
        }

        if (page.key === "a-honda") {
          return {
            unreadable: {
              yardCode: yardA.def.code,
              sliceKey: "honda",
              make: "Honda",
              reason: "Honda slice returned corrupted table.",
              advertisedCount: 1,
            },
          };
        }

        const rows = Schema.decodeUnknownSync(DemoRowsJson)(body.body);

        return {
          cars: rows.map((row) => ({
            yardCode: yardA.def.code,
            identityKey: row.vin,
            row,
          })),
          claimedTotal: { scope: "slice", count: rows.length },
        };
      },
      toVehicle: (row, y) =>
        VehicleResult.accepted({
          source: "rustyhook",
          vin: row.vin,
          year: row.year,
          make: row.make,
          model: row.model,
          color: row.color,
          stockNumber: row.stock,
          imageUrl: null,
          availableDate: row.availableDate,
          locationCode: y.code,
          locationName: y.name,
          locationCity: y.city,
          state: y.stateName,
          stateAbbr: y.state,
          lat: y.lat ?? 41.52,
          lng: y.lng ?? -88.05,
          section: null,
          row: "A1",
          space: null,
          detailsUrl: y.websiteUrl,
          partsUrl: null,
          pricesUrl: null,
          engine: null,
          trim: null,
          transmission: null,
        }),
    };

    const fordRows: DemoRow[] = [1, 2, 3, 4].map((i) => ({
      vin: makeValidVin("1YARDA", i),
      year: 2016,
      make: "Ford",
      model: "Focus",
      stock: `STK${String(i).padStart(6, "0")}`,
      color: "Blue",
      availableDate: DAY,
    }));

    const adapter: TransportAdapter = {
      kind: "http",
      name: "multi-yard-http",
      send: (req) => {
        const body =
          req.url === "https://multi-yard.test/a/ford" ? JSON.stringify(fordRows) : '{"ok":true}';

        return Effect.succeed({
          status: 200,
          finalUrl: req.url,
          headers: { "content-type": "application/json" },
          body,
          bytes: Buffer.byteLength(body),
        } satisfies TransportRawResponse);
      },
    };

    const db = PgliteClient.layer({});
    const r2 = createMemoryR2Bucket();

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        yield* setupSchema;
        yield* seedYardWithVehicles({ yard: yardA.census, vehicles: priorA });
        yield* seedYardWithVehicles({ yard: yardB.census, vehicles: priorB });
        yield* seedSourceCensusBaseline({
          source: "rustyhook",
          runId: "seed-multi",
          publishedAt: PRIOR_PUBLISHED_AT,
          accepted: priorA.length + priorB.length,
          sha256: "b".repeat(64),
          yards: [
            { code: yardA.def.code, accepted: priorA.length },
            { code: yardB.def.code, accepted: priorB.length },
          ],
        });

        const sql = yield* SqlClient.SqlClient;
        const dbLayer = Layer.succeed(SqlClient.SqlClient, sql);

        const runner = createUnifiedEngineChunkRunner({
          registered: registerEngineSource(definition),
          bucket: r2.bucket,
          transports: createEngineTransportRegistry({ httpAdapter: adapter }),
          loadPriorRun: () => loadEnginePriorRunSnapshot("rustyhook").pipe(Effect.provide(dbLayer)),
          sleep: () => Effect.void,
        });

        const outcome: SourceRunOutcome = yield* runSourceDailyIngestion({
          source: "rustyhook",
          day: DAY,
          runId: "run-multi-yard",
          runner,
          progressStore: createProgressStore(r2.bucket),
        });

        const liveVehicles = yield* sql<{ vin: string; location_code: string }>`
          SELECT vin, location_code FROM inventory.vehicle
          WHERE source = 'rustyhook' AND missing_since_at IS NULL
          ORDER BY location_code, vin`;

        const departures = yield* sql<{ vin: string; location_code: string }>`
          SELECT vin, location_code FROM inventory.vehicle_departure
          WHERE source = 'rustyhook'`;

        const publishedYards = yield* sql<{ code: string; disposition: string }>`
          SELECT code, disposition FROM inventory.source_census_published_yard
          WHERE source = 'rustyhook' AND day = ${DAY}::date
          ORDER BY code`;

        return { outcome, liveVehicles, departures, publishedYards };
      }).pipe(Effect.provide(db)),
    );

    expect(result.outcome.status).toBe("published");
    expect(result.outcome.accepted).toBe(4);
    expect(result.publishedYards).toEqual([
      { code: "yard-a", disposition: "accepted" },
      { code: "yard-b", disposition: "preserved" },
    ]);

    // Yard A's 4 read Fords + 1 kept Honda + Yard B's 2 preserved cars all stay live!
    expect(result.liveVehicles).toHaveLength(7);
    expect(result.liveVehicles.some((v) => v.vin === makeValidVin("1YARDA", 5))).toBe(true);
    expect(result.liveVehicles.filter((v) => v.location_code === "yard-b")).toHaveLength(2);
    expect(result.departures).toEqual([]);
  });

  test("engine-validated small-yard drop (21 -> 4) and elevated rejection ratio (11.3%) publish cleanly while Failed preserves prior inventory and increments failed_attempts", async () => {
    // Case A: rustyhook genuine small-yard drop 21 -> 4 (< 50 prior, below legacy floor 8 and legacy 50% floor 10).
    const rustyYard = makeTestYard("rustyhook", "rustyhook", "Rusty Hook");

    const prior21 = Array.from({ length: 21 }, (_, idx) =>
      makeTestVehicle("rustyhook", rustyYard.census, makeValidVin("1SMALL", idx + 1), idx + 1),
    );

    const dropDef: SourceDefinition<DemoRow> = {
      source: "rustyhook",
      yards: { kind: "static", yards: [rustyYard.def] },
      site: {
        baseUrl: "https://rusty.test",
        platform: "test-small",
        transport: "http",
        limits: { spacingMs: documentedOverride(0, "Test fixture spacing.") },
      },
      start: () => ({
        pages: [
          {
            key: "list",
            kind: "listing",
            url: "https://rusty.test/list",
            expectedMime: "application/json",
            yardCode: rustyYard.def.code,
          },
        ],
        initialState: undefined,
      }),
      read: (_page, body) => {
        const rows = Schema.decodeUnknownSync(DemoRowsJson)(body.body);

        return {
          cars: rows.map((row) => ({ yardCode: rustyYard.def.code, identityKey: row.vin, row })),
          claimedTotal: { scope: "yard", count: rows.length },
        };
      },
      toVehicle: (row, y) =>
        VehicleResult.accepted({
          source: "rustyhook",
          vin: row.vin,
          year: row.year,
          make: row.make,
          model: row.model,
          color: row.color,
          stockNumber: row.stock,
          imageUrl: null,
          availableDate: row.availableDate,
          locationCode: y.code,
          locationName: y.name,
          locationCity: y.city,
          state: y.stateName,
          stateAbbr: y.state,
          lat: y.lat ?? 41.52,
          lng: y.lng ?? -88.05,
          section: null,
          row: "A1",
          space: null,
          detailsUrl: y.websiteUrl,
          partsUrl: null,
          pricesUrl: null,
          engine: null,
          trim: null,
          transmission: null,
        }),
    };

    const fourRows: DemoRow[] = [1, 2, 3, 4].map((i) => ({
      vin: makeValidVin("1SMALL", i),
      year: 2016,
      make: "Ford",
      model: "Focus",
      stock: `STK${String(i).padStart(6, "0")}`,
      color: "Blue",
      availableDate: DAY,
    }));

    const rustyDb = PgliteClient.layer({});
    const rustyR2 = createMemoryR2Bucket();

    const rustyOutcome = await Effect.runPromise(
      Effect.gen(function* () {
        yield* setupSchema;
        yield* seedYardWithVehicles({ yard: rustyYard.census, vehicles: prior21 });
        yield* seedSourceCensusBaseline({
          source: "rustyhook",
          runId: "seed-rusty-21",
          publishedAt: PRIOR_PUBLISHED_AT,
          accepted: 21,
          sha256: "c".repeat(64),
          yards: [{ code: rustyYard.def.code, accepted: 21 }],
        });

        const sql = yield* SqlClient.SqlClient;
        const dbLayer = Layer.succeed(SqlClient.SqlClient, sql);

        const runner = createUnifiedEngineChunkRunner({
          registered: registerEngineSource(dropDef),
          bucket: rustyR2.bucket,
          transports: createEngineTransportRegistry({
            httpAdapter: {
              kind: "http",
              name: "rusty-http",
              send: (req) => {
                const body = JSON.stringify(fourRows);

                return Effect.succeed({
                  status: 200,
                  finalUrl: req.url,
                  headers: { "content-type": "application/json" },
                  body,
                  bytes: Buffer.byteLength(body),
                });
              },
            },
          }),
          loadPriorRun: () => loadEnginePriorRunSnapshot("rustyhook").pipe(Effect.provide(dbLayer)),
          sleep: () => Effect.void,
        });

        const outcome: SourceRunOutcome = yield* runSourceDailyIngestion({
          source: "rustyhook",
          day: DAY,
          runId: "run-rusty-4",
          runner,
          progressStore: createProgressStore(rustyR2.bucket),
        });

        return outcome;
      }).pipe(Effect.provide(rustyDb)),
    );

    expect(rustyOutcome.status).toBe("published");
    expect(rustyOutcome.accepted).toBe(4);

    // Case B: alshned with 11.3% rejected rows (11 rejected out of 97 -> 11.34% > legacy 10%, within engine's 30% notReadMaxRatio).
    const alshnedYard = makeTestYard("alshned", "bristol", "Al's & Ed's Bristol");

    const priorAlshned = Array.from({ length: 86 }, (_, idx) =>
      makeTestVehicle("alshned", alshnedYard.census, makeValidVin("1ALSHN", idx + 1), idx + 1),
    );

    const alshnedDef: SourceDefinition<DemoRow> = {
      source: "alshned",
      yards: { kind: "static", yards: [alshnedYard.def] },
      site: {
        baseUrl: "https://alshned.test",
        platform: "test-alshned",
        transport: "http",
        limits: { spacingMs: documentedOverride(0, "Test fixture spacing.") },
      },
      start: () => ({
        pages: [
          {
            key: "list",
            kind: "listing",
            url: "https://alshned.test/list",
            expectedMime: "application/json",
            yardCode: alshnedYard.def.code,
          },
        ],
        initialState: undefined,
      }),
      read: (_page, body) => {
        const parsed = Schema.decodeUnknownSync(DemoRejectedPageJson)(body.body);

        return {
          cars: parsed.rows.map((row) => ({
            yardCode: alshnedYard.def.code,
            identityKey: row.vin,
            row,
          })),
          rejected: Array.from({ length: parsed.rejectedCount }, (_, i) => ({
            yardCode: alshnedYard.def.code,
            vin: null,
            reason: `missing-vin-${i}`,
          })),
        };
      },
      toVehicle: (row, y) =>
        VehicleResult.accepted({
          source: "alshned",
          vin: row.vin,
          year: row.year,
          make: row.make,
          model: row.model,
          color: row.color,
          stockNumber: row.stock,
          imageUrl: null,
          availableDate: row.availableDate,
          locationCode: y.code,
          locationName: y.name,
          locationCity: y.city,
          state: y.stateName,
          stateAbbr: y.state,
          lat: y.lat ?? 41.52,
          lng: y.lng ?? -88.05,
          section: null,
          row: "A1",
          space: null,
          detailsUrl: y.websiteUrl,
          partsUrl: null,
          pricesUrl: null,
          engine: null,
          trim: null,
          transmission: null,
        }),
    };

    const alshnedDb = PgliteClient.layer({});
    const alshnedR2 = createMemoryR2Bucket();

    const alshnedOutcome = await Effect.runPromise(
      Effect.gen(function* () {
        yield* setupSchema;
        yield* seedYardWithVehicles({ yard: alshnedYard.census, vehicles: priorAlshned });
        yield* seedSourceCensusBaseline({
          source: "alshned",
          runId: "seed-alshned",
          publishedAt: PRIOR_PUBLISHED_AT,
          accepted: 86,
          sha256: "d".repeat(64),
          yards: [{ code: alshnedYard.def.code, accepted: 86 }],
        });

        const sql = yield* SqlClient.SqlClient;
        const dbLayer = Layer.succeed(SqlClient.SqlClient, sql);

        const runner = createUnifiedEngineChunkRunner({
          registered: registerEngineSource(alshnedDef),
          bucket: alshnedR2.bucket,
          transports: createEngineTransportRegistry({
            httpAdapter: {
              kind: "http",
              name: "alshned-http",
              send: (req) => {
                const body = JSON.stringify({
                  rows: priorAlshned.map((v, i) => ({
                    vin: v.vin,
                    year: v.year,
                    make: v.make,
                    model: v.model,
                    stock: v.stockNumber ?? `STK${i}`,
                    color: v.color,
                    availableDate: DAY,
                  })),
                  rejectedCount: 11,
                });

                return Effect.succeed({
                  status: 200,
                  finalUrl: req.url,
                  headers: { "content-type": "application/json" },
                  body,
                  bytes: Buffer.byteLength(body),
                });
              },
            },
          }),
          loadPriorRun: () => loadEnginePriorRunSnapshot("alshned").pipe(Effect.provide(dbLayer)),
          sleep: () => Effect.void,
        });

        const outcome: SourceRunOutcome = yield* runSourceDailyIngestion({
          source: "alshned",
          day: DAY,
          runId: "run-alshned-11pct",
          runner,
          progressStore: createProgressStore(alshnedR2.bucket),
        });

        return outcome;
      }).pipe(Effect.provide(alshnedDb)),
    );

    expect(alshnedOutcome.status).toBe("published");
    expect(alshnedOutcome.accepted).toBe(86);

    // Case C: Failed outcome preserves prior inventory, does not advance checkpoint, increments failed_attempts, cleans up R2.
    const failDb = PgliteClient.layer({});
    const failR2 = createMemoryR2Bucket();

    const failDef: SourceDefinition<DemoRow> = {
      ...dropDef,
      read: () => ({
        yardGuardFailure: {
          yardCode: rustyYard.def.code,
          reason: "owner-or-config-changed",
          detail: "Site ownership header changed unexpectedly.",
        },
      }),
    };

    const failCheck = await Effect.runPromise(
      Effect.gen(function* () {
        yield* setupSchema;
        yield* seedYardWithVehicles({ yard: rustyYard.census, vehicles: prior21 });
        yield* seedSourceCensusBaseline({
          source: "rustyhook",
          runId: "seed-fail",
          publishedAt: PRIOR_PUBLISHED_AT,
          accepted: 21,
          sha256: "e".repeat(64),
          yards: [{ code: rustyYard.def.code, accepted: 21 }],
        });

        const sql = yield* SqlClient.SqlClient;
        const dbLayer = Layer.succeed(SqlClient.SqlClient, sql);

        const runner = createUnifiedEngineChunkRunner({
          registered: registerEngineSource(failDef),
          bucket: failR2.bucket,
          transports: createEngineTransportRegistry({
            httpAdapter: {
              kind: "http",
              name: "fail-http",
              send: (req) =>
                Effect.succeed({
                  status: 200,
                  finalUrl: req.url,
                  headers: { "content-type": "application/json" },
                  body: "{}",
                  bytes: 2,
                }),
            },
          }),
          loadPriorRun: () => loadEnginePriorRunSnapshot("rustyhook").pipe(Effect.provide(dbLayer)),
          sleep: () => Effect.void,
        });

        const outcome = yield* runSourceDailyIngestion({
          source: "rustyhook",
          day: DAY,
          runId: "run-rusty-fail",
          runner,
          progressStore: createProgressStore(failR2.bucket),
        });

        const [dayRow] = yield* listSourceDays(DAY);

        const [liveCount] = yield* sql<{ n: number }>`
          SELECT count(*)::integer AS n FROM inventory.vehicle
          WHERE source = 'rustyhook' AND missing_since_at IS NULL`;

        return { outcome, dayRow, liveCount: liveCount?.n ?? 0, r2Keys: failR2.keys() };
      }).pipe(Effect.provide(failDb)),
    );

    expect(failCheck.outcome.status).toBe("held");
    expect(failCheck.dayRow?.failedAttempts).toBe(1);
    expect(failCheck.liveCount).toBe(21);
    expect(failCheck.r2Keys.filter((k) => k.startsWith("engine-parts/"))).toEqual([]);
  }, 15_000);

  test("changed contact details publish the cars with one notice, and another business publishes nothing and sends none", async () => {
    const yard = makeTestYard("rustyhook", "rustyhook", "Rusty Hook");

    const rows: DemoRow[] = [1, 2, 3].map((i) => ({
      vin: makeValidVin("1SMALL", i),
      year: 2016,
      make: "Ford",
      model: "Focus",
      stock: `STK${String(i).padStart(6, "0")}`,
      color: "Blue",
      availableDate: DAY,
    }));

    const definition: SourceDefinition<DemoRow> = {
      source: "rustyhook",
      yards: { kind: "static", yards: [yard.def] },
      site: {
        baseUrl: "https://rusty.test",
        platform: "test-contacts",
        transport: "http",
        // One page per chunk, so the owner page's finding must survive a resume.
        limits: {
          spacingMs: documentedOverride(0, "Test fixture spacing."),
          maxPagesPerChunk: documentedOverride(1, "Test fixture chunking."),
        },
      },
      start: () => ({
        pages: [
          {
            key: "owner",
            kind: "owner-guard",
            url: "https://rusty.test/contact",
            expectedMime: "text/html",
            yardCode: yard.def.code,
          },
        ],
        initialState: undefined,
      }),
      read: (page, body) => {
        if (page.key === "owner") {
          const contacts = pageContacts(yard.def.code, body.body, ["postalCode", "phone"]);

          return body.body.includes("Rusty Hook")
            ? {
                contacts,
                next: [
                  {
                    key: "list",
                    kind: "listing",
                    url: "https://rusty.test/list",
                    expectedMime: "application/json",
                    yardCode: yard.def.code,
                  },
                ],
              }
            : {
                contacts,
                yardGuardFailure: {
                  yardCode: yard.def.code,
                  reason: "owner-or-config-changed",
                  detail: "Another business.",
                },
              };
        }

        return {
          cars: Schema.decodeUnknownSync(DemoRowsJson)(body.body).map((row) => ({
            yardCode: yard.def.code,
            identityKey: row.vin,
            row,
          })),
        };
      },
      toVehicle: (row) =>
        VehicleResult.accepted(
          makeTestVehicle("rustyhook", yard.census, row.vin, 1, { stockNumber: row.stock }),
        ),
    };

    const changedHtml = (name: string) =>
      `<html><body>${name} 100 Main St, Joliet, IL 60499 <a href="tel:815-555-0100">Call</a></body></html>`;

    const botCheck =
      "<html><head><title>Just a moment...</title></head><body>Checking your browser</body></html>";

    const notices: YardContactNotice[] = [];

    const crawl = Effect.fnUntraced(function* (runId: string, ownerHtml: string) {
      const r2 = createMemoryR2Bucket();
      const sql = yield* SqlClient.SqlClient;
      const dbLayer = Layer.succeed(SqlClient.SqlClient, sql);
      // Each crawl starts the day again, without waiting out the last one's retry delay.
      yield* sql`DELETE FROM inventory.ingestion_source_day`;

      return yield* runSourceDailyIngestion({
        source: "rustyhook",
        day: DAY,
        runId,
        progressStore: createProgressStore(r2.bucket),
        // It crashes after every notice, which must never hold back the cars.
        onYardContacts: (notice) =>
          Effect.sync(() => void notices.push(notice)).pipe(
            Effect.andThen(Effect.die("storage is down")),
          ),
        runner: createUnifiedEngineChunkRunner({
          registered: registerEngineSource(definition),
          bucket: r2.bucket,
          transports: createEngineTransportRegistry({
            httpAdapter: {
              kind: "http",
              name: "rusty-http",
              send: (req) => {
                const isOwner = req.url.endsWith("/contact");
                const body = isOwner ? ownerHtml : JSON.stringify(rows);

                return Effect.succeed({
                  status: 200,
                  finalUrl: req.url,
                  headers: { "content-type": isOwner ? "text/html" : "application/json" },
                  body,
                  bytes: Buffer.byteLength(body),
                });
              },
            },
          }),
          loadPriorRun: () => loadEnginePriorRunSnapshot("rustyhook").pipe(Effect.provide(dbLayer)),
          sleep: () => Effect.void,
        }),
      });
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* setupSchema;
        yield* seedSourceCensusBaseline({
          source: "rustyhook",
          runId: "seed-contacts",
          publishedAt: PRIOR_PUBLISHED_AT,
          accepted: 3,
          sha256: "d".repeat(64),
          yards: [{ code: yard.def.code, accepted: 3 }],
        });

        expect((yield* crawl("run-bot-check", botCheck)).status).toBe("held");
        expect((yield* crawl("run-other", changedHtml("Other Salvage"))).status).toBe("held");
        expect(notices).toEqual([]);

        expect(yield* crawl("run-changed", changedHtml("Rusty Hook"))).toMatchObject({
          status: "published",
          accepted: 3,
        });
      }).pipe(Effect.provide(PgliteClient.layer({}))),
    );

    expect(notices).toEqual([
      {
        source: "rustyhook",
        day: DAY,
        checks: [
          {
            yard: "rustyhook",
            name: "Rusty Hook",
            changes: [
              { field: "postalCode", ours: "60433", theirs: "60499" },
              { field: "phone", ours: "815-723-3011", theirs: "815-555-0100" },
            ],
          },
        ],
      },
    ]);
  });

  test("20% publication drop guard (prior >= 50) remains active for engine-validated large-yard drops", async () => {
    const yard = makeTestYard("rustyhook", "rustyhook", "Rusty Hook Large");

    const prior60 = Array.from({ length: 60 }, (_, idx) =>
      makeTestVehicle("rustyhook", yard.census, makeValidVin("1GUARD", idx + 1), idx + 1),
    );

    // Drop 60 -> 40 (33.3% > 20% guard threshold for 1-day-old publish).
    const fortyRows: DemoRow[] = Array.from({ length: 40 }, (_, idx) => ({
      vin: makeValidVin("1GUARD", idx + 1),
      year: 2016,
      make: "Ford",
      model: "Focus",
      stock: `STK${String(idx + 1).padStart(6, "0")}`,
      color: "Blue",
      availableDate: DAY,
    }));

    const def: SourceDefinition<DemoRow> = {
      source: "rustyhook",
      yards: { kind: "static", yards: [yard.def] },
      site: {
        baseUrl: "https://guard.test",
        platform: "test-guard",
        transport: "http",
        limits: { spacingMs: documentedOverride(0, "Test fixture spacing.") },
      },
      start: () => ({
        pages: [
          {
            key: "list",
            kind: "listing",
            url: "https://guard.test/list",
            expectedMime: "application/json",
            yardCode: yard.def.code,
          },
        ],
        initialState: undefined,
      }),
      read: (_page, body) => {
        const rows = Schema.decodeUnknownSync(DemoRowsJson)(body.body);

        return {
          cars: rows.map((row) => ({ yardCode: yard.def.code, identityKey: row.vin, row })),
          claimedTotal: { scope: "yard", count: rows.length },
        };
      },
      toVehicle: (row, y) =>
        VehicleResult.accepted({
          source: "rustyhook",
          vin: row.vin,
          year: row.year,
          make: row.make,
          model: row.model,
          color: row.color,
          stockNumber: row.stock,
          imageUrl: null,
          availableDate: row.availableDate,
          locationCode: y.code,
          locationName: y.name,
          locationCity: y.city,
          state: y.stateName,
          stateAbbr: y.state,
          lat: y.lat ?? 41.52,
          lng: y.lng ?? -88.05,
          section: null,
          row: "A1",
          space: null,
          detailsUrl: y.websiteUrl,
          partsUrl: null,
          pricesUrl: null,
          engine: null,
          trim: null,
          transmission: null,
        }),
    };

    const db = PgliteClient.layer({});
    const r2 = createMemoryR2Bucket();
    const recentPriorAt = NOW_MS - 24 * 60 * 60 * 1000;

    const guarded = await Effect.runPromise(
      Effect.gen(function* () {
        yield* setupSchema;
        yield* seedYardWithVehicles({
          yard: yard.census,
          vehicles: prior60,
          priorPublishedAt: recentPriorAt,
        });
        yield* seedSourceCensusBaseline({
          source: "rustyhook",
          runId: "seed-guard-60",
          publishedAt: recentPriorAt - 86_400_000,
          accepted: 60,
          sha256: "f".repeat(64),
          yards: [{ code: yard.def.code, accepted: 60 }],
        });

        const sql = yield* SqlClient.SqlClient;

        // Record a recent committed publication (1 day ago) so the 20% 1-day drop guard applies.
        const prevDay = new Date(Date.parse(`${DAY}T00:00:00Z`) - 86_400_000)
          .toISOString()
          .slice(0, 10);

        yield* sql`INSERT INTO inventory.source_census(source, day, run_id, closure_sha256, plan, receipt)
          VALUES('rustyhook', ${prevDay}::date, 'prev-60', ${"f".repeat(64)},
            ${JSON.stringify({ ordinaryClock: { commitStartedAt: recentPriorAt, publishedAt: recentPriorAt } })}::jsonb,
            ${JSON.stringify({ source: "rustyhook", day: prevDay, runId: "prev-60", closureSha256: "f".repeat(64), accepted: 60, observed: 60, yards: 1, committedAt: recentPriorAt })}::jsonb)`;
        yield* sql`INSERT INTO inventory.source_census_published_yard(source, day, run_id, code, disposition, accepted, observed)
          VALUES('rustyhook', ${prevDay}::date, 'prev-60', 'rustyhook', 'accepted', 60, 60)`;

        const dbLayer = Layer.succeed(SqlClient.SqlClient, sql);

        const runner = createUnifiedEngineChunkRunner({
          registered: registerEngineSource(def),
          bucket: r2.bucket,
          transports: createEngineTransportRegistry({
            httpAdapter: {
              kind: "http",
              name: "guard-http",
              send: (req) => {
                const body = JSON.stringify(fortyRows);

                return Effect.succeed({
                  status: 200,
                  finalUrl: req.url,
                  headers: { "content-type": "application/json" },
                  body,
                  bytes: Buffer.byteLength(body),
                });
              },
            },
          }),
          loadPriorRun: () => loadEnginePriorRunSnapshot("rustyhook").pipe(Effect.provide(dbLayer)),
          sleep: () => Effect.void,
        });

        const outcome: SourceRunOutcome = yield* runSourceDailyIngestion({
          source: "rustyhook",
          day: DAY,
          runId: "run-guard-drop",
          runner,
          progressStore: createProgressStore(r2.bucket),
        });

        const [liveCount] = yield* sql<{ n: number }>`
          SELECT count(*)::integer AS n FROM inventory.vehicle
          WHERE source = 'rustyhook' AND missing_since_at IS NULL`;

        return { outcome, liveCount: liveCount?.n ?? 0 };
      }).pipe(Effect.provide(db)),
    );

    expect(guarded.outcome.status).toBe("rejected");
    expect(guarded.outcome.error).toContain("per-yard drop guard");
    expect(guarded.liveCount).toBe(60);
  });

  test("joliet end-to-end fixture runs through the unified engine host bridge into PGlite with exact yard code, normalization, and departure tracking", async () => {
    const jolietYard: CensusYard = {
      source: "joliet",
      code: "joliet",
      name: "Joliet U-Pull-It",
      operator: "Joliet U-Pull-It",
      address: "1014 E. Washington Street",
      city: "Joliet",
      state: "IL",
      postalCode: "60433",
      lat: 41.5224678,
      lng: -88.0560742,
      websiteUrl: "https://www.jolietupullit.com/inventory",
      phone: "815-723-3011",
      email: "jolietupullit@gmail.com",
    };

    const departedVin = "1G1ZT53806F100009";
    const continuingVin = "1FAHP2J89EG117594";
    const arrivingVin = "19XFB2F59FE000001";

    const priorVehicles = [
      makeTestVehicle("joliet", jolietYard, continuingVin, 75102, {
        year: 2014,
        make: "Ford",
        model: "Taurus",
        color: "Blue",
        row: "98",
        availableDate: "2026-08-19",
      }),
      makeTestVehicle("joliet", jolietYard, departedVin, 75100, {
        year: 2006,
        make: "Chevrolet",
        model: "Malibu",
        color: "White",
        row: "10",
        availableDate: "2026-08-10",
      }),
    ];

    const configJson = JSON.stringify({
      success: true,
      yard_info: { yard_id: "joliet_u_pull_it", status: "active" },
    });

    const html = [
      "<!doctype html><html><body>",
      "<footer>Joliet U-Pull-It 1014 E. Washington Street Joliet, IL 60433 (815) 723-3011</footer>",
      '<table class="table table-parts"><thead><tr>',
      "<th>Year</th><th>Make</th><th>Model</th><th>Stock#</th><th>Vehicle Row</th><th>Date Set in Yard</th>",
      "</tr></thead><tbody>",
      "<tr><td>2014</td><td>FORD</td><td>TAURUS</td><td>STK075102</td><td>99</td><td>08.19.26</td></tr>",
      "<tr><td>2015</td><td>HONDA</td><td>CIVIC</td><td>STK075103</td><td>12</td><td>08.20.26</td></tr>",
      "</tbody></table></body></html>",
    ].join("");

    const searchJson = JSON.stringify({
      success: true,
      match_count: 2,
      matches: [
        {
          stock: "STK075102",
          year: 2014,
          yardLocation: "Joliet U-Pull-It",
          sourceSystem: "crush",
          vin: continuingVin,
          make: "FORD",
          model: "TAURUS",
          color: "BURNT",
          vehicleRow: "99",
          dateAdded: `${DAY}T09:00:18.943`,
        },
        {
          stock: "STK075103",
          year: 2015,
          yardLocation: "Joliet U-Pull-It",
          sourceSystem: "crush",
          vin: arrivingVin,
          make: "HONDA",
          model: "CIVIC",
          color: "BLUE",
          vehicleRow: "12",
          dateAdded: `${DAY}T11:30:00.000`,
        },
      ],
      search_criteria: {
        yard_id: "joliet_u_pull_it",
        year_min: 1886,
        year_max: 2100,
        make: null,
        model: null,
      },
    });

    const jolietProxyAdapter = createRemoteEngineFetchAdapter("proxy", (body) => {
      const req = Schema.decodeUnknownSync(EngineFetchPayloadJson)(body);

      const responseBody =
        req.url === `${VINPLUS_API}/api/yard-info/joliet`
          ? configJson
          : req.url === "https://www.jolietupullit.com/inventory"
            ? html
            : searchJson;

      const contentType =
        req.url === "https://www.jolietupullit.com/inventory"
          ? "text/html; charset=utf-8"
          : "application/json";

      return Effect.succeed({
        status: 200,
        text: JSON.stringify({
          ok: true,
          status: 200,
          finalUrl: req.url,
          headers: { "content-type": contentType },
          setCookies: [],
          body: responseBody,
          bytes: Buffer.byteLength(responseBody),
        }),
      });
    });

    const db = PgliteClient.layer({});
    const r2 = createMemoryR2Bucket();

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        yield* setupSchema;
        yield* seedYardWithVehicles({ yard: jolietYard, vehicles: priorVehicles });
        yield* seedSourceCensusBaseline({
          source: "joliet",
          runId: "seed-joliet",
          publishedAt: PRIOR_PUBLISHED_AT,
          accepted: priorVehicles.length,
          sha256: "1".repeat(64),
          yards: [{ code: "joliet", accepted: priorVehicles.length }],
        });

        const sql = yield* SqlClient.SqlClient;
        const dbLayer = Layer.succeed(SqlClient.SqlClient, sql);
        const registered = getUnifiedEngineSource("joliet");
        expect(registered).not.toBeNull();

        if (registered === null) throw new Error("Expected joliet in UNIFIED_ENGINE_LIVE_SOURCES.");

        const runner = createUnifiedEngineChunkRunner({
          registered,
          bucket: r2.bucket,
          transports: createEngineTransportRegistry({ proxyAdapter: jolietProxyAdapter }),
          loadPriorRun: () => loadEnginePriorRunSnapshot("joliet").pipe(Effect.provide(dbLayer)),
          sleep: () => Effect.void,
        });

        const outcome: SourceRunOutcome = yield* runSourceDailyIngestion({
          source: "joliet",
          day: DAY,
          runId: "run-joliet-e2e",
          runner,
          progressStore: createProgressStore(r2.bucket),
        });

        const vehicles = yield* sql<{
          vin: string;
          location_code: string;
          make: string;
          model: string;
          color: string | null;
          row: string | null;
          available_date: string | null;
          missing_since_at: number | null;
        }>`SELECT vin, location_code, make, model, color, "row", available_date, missing_since_at::float8 AS missing_since_at
          FROM inventory.vehicle
          WHERE source = 'joliet'
          ORDER BY vin`;

        const departures = yield* sql<{ vin: string; location_code: string }>`
          SELECT vin, location_code FROM inventory.vehicle_departure
          WHERE source = 'joliet'`;

        const yards = yield* sql<{ code: string; name: string; state: string }>`
          SELECT code, name, state FROM inventory.yard WHERE source = 'joliet'`;

        return { outcome, vehicles, departures, yards, r2Keys: r2.keys() };
      }).pipe(Effect.provide(db)),
    );

    expect(result.outcome.status).toBe("published");
    expect(result.outcome.accepted).toBe(2);
    expect(result.outcome.yards).toBe(1);

    expect(result.yards).toEqual([{ code: "joliet", name: "Joliet U-Pull-It", state: "IL" }]);

    const byVin = new Map(result.vehicles.map((v) => [v.vin, v]));
    const taurus = byVin.get(continuingVin);
    const civic = byVin.get(arrivingVin);
    const malibu = byVin.get(departedVin);

    // Continuing vehicle updated (row 98 -> 99, burnt color stripped -> null, still live).
    expect(taurus?.location_code).toBe("joliet");
    expect(taurus?.color).toBeNull();
    expect(taurus?.row).toBe("99");
    expect(taurus?.available_date).toBe(DAY);
    expect(taurus?.missing_since_at).toBeNull();

    // New arrival inserted cleanly.
    expect(civic?.location_code).toBe("joliet");
    expect(civic?.make).toBe("Honda");
    expect(civic?.color).toBe("Blue");
    expect(civic?.available_date).toBe(DAY);
    expect(civic?.missing_since_at).toBeNull();

    // Departed prior car marked missing and recorded in vehicle_departure.
    expect(malibu?.missing_since_at).not.toBeNull();
    expect(result.departures).toEqual([{ vin: departedVin, location_code: "joliet" }]);

    // R2 engine parts cleaned up after publish.
    expect(result.r2Keys.filter((k) => k.startsWith(`engine-parts/${DAY}/joliet/`))).toEqual([]);

    // Confirm JOLIET_SOURCE transport contract matches routing.
    expect(JOLIET_SOURCE.site.transport).toBe("proxy");
  });

  test("runDuePass routes joliet through unified engine container engineFetch (and stops slot) while leaving legacy sources on legacy runner", async () => {
    const jolietYard: CensusYard = {
      source: "joliet",
      code: "joliet",
      name: "Joliet U-Pull-It",
      operator: "Joliet U-Pull-It",
      address: "1014 E. Washington Street",
      city: "Joliet",
      state: "IL",
      postalCode: "60433",
      lat: 41.5224678,
      lng: -88.0560742,
      websiteUrl: "https://www.jolietupullit.com/inventory",
      phone: "815-723-3011",
      email: "jolietupullit@gmail.com",
    };

    const priorJoliet = [
      makeTestVehicle("joliet", jolietYard, "1FAHP2J89EG117594", 75102, {
        year: 2014,
        make: "Ford",
        model: "Taurus",
        availableDate: "2026-08-19",
      }),
    ];

    const configJson = JSON.stringify({
      success: true,
      yard_info: { yard_id: "joliet_u_pull_it", status: "active" },
    });

    const html = [
      "<!doctype html><html><body>",
      "<footer>Joliet U-Pull-It 1014 E. Washington Street Joliet, IL 60433 (815) 723-3011</footer>",
      '<table class="table table-parts"><thead><tr>',
      "<th>Year</th><th>Make</th><th>Model</th><th>Stock#</th><th>Vehicle Row</th><th>Date Set in Yard</th>",
      "</tr></thead><tbody>",
      "<tr><td>2014</td><td>FORD</td><td>TAURUS</td><td>STK075102</td><td>99</td><td>08.19.26</td></tr>",
      "</tbody></table></body></html>",
    ].join("");

    const searchJson = JSON.stringify({
      success: true,
      match_count: 1,
      matches: [
        {
          stock: "STK075102",
          year: 2014,
          yardLocation: "Joliet U-Pull-It",
          sourceSystem: "crush",
          vin: "1FAHP2J89EG117594",
          make: "FORD",
          model: "TAURUS",
          color: "BLUE",
          vehicleRow: "99",
          dateAdded: `${DAY}T09:00:18.943`,
        },
      ],
      search_criteria: {
        yard_id: "joliet_u_pull_it",
        year_min: 1886,
        year_max: 2100,
        make: null,
        model: null,
      },
    });

    const db = PgliteClient.layer({});
    const r2 = createMemoryR2Bucket();
    const legacyChunkCalls: string[] = [];
    const quietYardReports: { source: string; day: string; runId: string }[] = [];
    const engineFetchCalls: Array<{ slotName: string; url: string; transport: string }> = [];
    const stoppedSlots: string[] = [];

    const configLayer = ConfigProvider.layer(
      ConfigProvider.fromUnknown({
        INGESTION_CONTAINER_SECRET: "test-secret",
        INGESTION_ENABLED_SOURCES: "joliet,chesterfield",
      }),
    );

    const passResult = await Effect.runPromise(
      Effect.gen(function* () {
        yield* setupSchema;
        yield* seedYardWithVehicles({ yard: jolietYard, vehicles: priorJoliet });
        yield* seedSourceCensusBaseline({
          source: "joliet",
          runId: "seed-joliet-pass",
          publishedAt: PRIOR_PUBLISHED_AT,
          accepted: 1,
          sha256: "2".repeat(64),
          yards: [{ code: "joliet", accepted: 1 }],
        });

        const sql = yield* SqlClient.SqlClient;
        const dbLayer = Layer.succeed(SqlClient.SqlClient, sql);

        return yield* runDuePass(
          { day: DAY, requestedSources: ["joliet", "chesterfield"], republish: false },
          dbLayer,
          (body) => {
            const parsed = Schema.decodeUnknownSync(ChunkSourcePayloadJson)(body);
            legacyChunkCalls.push(`http:${parsed.source}`);

            return Effect.succeed({
              status: 200,
              text: JSON.stringify({
                source: parsed.source,
                status: "failed",
                terminal: false,
                cursor: null,
                pagesProcessed: 0,
                raw: 0,
                processed: 0,
                rejected: 0,
                duplicateVehicles: 0,
                vehicles: [],
                yards: [],
                observedVins: [],
                errors: ["legacy stub"],
              }),
            });
          },
          (_slotName, body) => {
            const parsed = Schema.decodeUnknownSync(ChunkSourcePayloadJson)(body);
            legacyChunkCalls.push(`container:${parsed.source}`);

            return Effect.succeed({
              status: 500,
              text: "should not call legacy container for joliet",
            });
          },
          (slotName) =>
            Effect.sync(() => {
              stoppedSlots.push(slotName);
            }),
          () => Effect.void,
          () => Effect.void,
          () => Effect.succeed(true),
          () => Effect.succeed({ status: "missing" as const }),
          (source) => createSourceProgressStore(r2.bucket, source),
          {
            load: () => Effect.succeed({ status: "missing" as const }),
            save: () => Effect.void,
          },
          {
            load: () => Effect.succeed({ status: "missing" as const }),
            merge: () => Effect.void,
            reserve: () => Effect.void,
          },
          {
            load: () => Effect.succeed([]),
            merge: () => Effect.void,
          },
          {
            load: () => Effect.succeed({ status: "missing" as const }),
            merge: () => Effect.void,
          },
          {
            load: () => Effect.succeed({}),
            save: () => Effect.void,
          },
          () => Effect.succeed({}),
          () => Effect.void,
          () => Effect.succeed(false),
          {
            saveCensus: publishSourceCensus,
            engineBucket: r2.bucket,
            engineSleep: () => Effect.void,
            reportQuietYards: (source, reportedDay, runId) =>
              Effect.sync(() => void quietYardReports.push({ source, day: reportedDay, runId })),
            callContainerEngineFetch: (slotName, body) => {
              const req = Schema.decodeUnknownSync(EngineFetchPayloadJson)(body);
              engineFetchCalls.push({ slotName, url: req.url, transport: req.transport });

              const responseBody =
                req.url === `${VINPLUS_API}/api/yard-info/joliet`
                  ? configJson
                  : req.url === "https://www.jolietupullit.com/inventory"
                    ? html
                    : searchJson;

              const contentType =
                req.url === "https://www.jolietupullit.com/inventory"
                  ? "text/html; charset=utf-8"
                  : "application/json";

              return Effect.succeed({
                status: 200,
                text: JSON.stringify({
                  ok: true,
                  status: 200,
                  finalUrl: req.url,
                  headers: { "content-type": contentType },
                  setCookies: [],
                  body: responseBody,
                  bytes: Buffer.byteLength(responseBody),
                }),
              });
            },
          },
        );
      }).pipe(Effect.provide(Layer.mergeAll(db, configLayer))),
    );

    const jolietOutcome = passResult.outcomes.find((o) => o.source === "joliet");
    const legacyPeerOutcome = passResult.outcomes.find((o) => o.source === "chesterfield");

    expect(jolietOutcome?.status).toBe("published");
    expect(jolietOutcome?.accepted).toBe(1);
    expect(legacyPeerOutcome?.status).toBe("missing_baseline");
    // Yards left unread are looked for after a source published, and only then.
    expect(quietYardReports).toEqual([
      { source: "joliet", day: passResult.day, runId: jolietOutcome?.runId ?? "" },
    ]);

    // Joliet went exclusively through unified engine container engineFetch (never legacy container chunk).
    expect(engineFetchCalls.length).toBeGreaterThanOrEqual(3);
    expect(engineFetchCalls.every((c) => c.transport === "proxy")).toBe(true);
    expect(legacyChunkCalls).toEqual([]);
    expect(stoppedSlots.length).toBe(1);
  });

  test("RetryLater on transient joliet transport drop does not poison checkpoint diagnostics and next healthy pass publishes cleanly", async () => {
    const jolietYard: CensusYard = {
      source: "joliet",
      code: "joliet",
      name: "Joliet U-Pull-It",
      operator: "Joliet U-Pull-It",
      address: "1014 E. Washington Street",
      city: "Joliet",
      state: "IL",
      postalCode: "60433",
      lat: 41.5224678,
      lng: -88.0560742,
      websiteUrl: "https://www.jolietupullit.com/inventory",
      phone: "815-723-3011",
      email: "jolietupullit@gmail.com",
    };

    const priorJoliet = [
      makeTestVehicle("joliet", jolietYard, "1FAHP2J89EG117594", 75102, {
        year: 2014,
        make: "Ford",
        model: "Taurus",
        availableDate: DAY,
      }),
    ];

    const configJson = JSON.stringify({
      success: true,
      yard_info: { yard_id: "joliet_u_pull_it", status: "active" },
    });

    const html = [
      "<!doctype html><html><body>",
      "<footer>Joliet U-Pull-It 1014 E. Washington Street Joliet, IL 60433 (815) 723-3011</footer>",
      '<table class="table table-parts"><thead><tr>',
      "<th>Year</th><th>Make</th><th>Model</th><th>Stock#</th><th>Vehicle Row</th><th>Date Set in Yard</th>",
      "</tr></thead><tbody>",
      "<tr><td>2014</td><td>FORD</td><td>TAURUS</td><td>STK075102</td><td>99</td><td>12.28.26</td></tr>",
      "</tbody></table></body></html>",
    ].join("");

    const searchJson = JSON.stringify({
      success: true,
      match_count: 1,
      matches: [
        {
          stock: "STK075102",
          year: 2014,
          yardLocation: "Joliet U-Pull-It",
          sourceSystem: "crush",
          vin: "1FAHP2J89EG117594",
          make: "FORD",
          model: "TAURUS",
          color: "BLUE",
          vehicleRow: "99",
          dateAdded: `${DAY}T09:00:18.943`,
        },
      ],
      search_criteria: {
        yard_id: "joliet_u_pull_it",
        year_min: 1886,
        year_max: 2100,
        make: null,
        model: null,
      },
    });

    const db = PgliteClient.layer({});
    const r2 = createMemoryR2Bucket();
    let failInventoryOnce = true;

    const proxyAdapter = createRemoteEngineFetchAdapter("proxy", (body) => {
      const req = Schema.decodeUnknownSync(EngineFetchPayloadJson)(body);

      if (req.url === "https://www.jolietupullit.com/inventory" && failInventoryOnce) {
        failInventoryOnce = false;

        return Effect.succeed({
          status: 200,
          text: JSON.stringify({
            ok: false,
            failureKind: "network",
            url: req.url,
            detail: "Simulated transient socket reset",
          }),
        });
      }

      const responseBody =
        req.url === `${VINPLUS_API}/api/yard-info/joliet`
          ? configJson
          : req.url === "https://www.jolietupullit.com/inventory"
            ? html
            : searchJson;

      const contentType =
        req.url === "https://www.jolietupullit.com/inventory"
          ? "text/html; charset=utf-8"
          : "application/json";

      return Effect.succeed({
        status: 200,
        text: JSON.stringify({
          ok: true,
          status: 200,
          finalUrl: req.url,
          headers: { "content-type": contentType },
          setCookies: [],
          body: responseBody,
          bytes: Buffer.byteLength(responseBody),
        }),
      });
    });

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        yield* setupSchema;
        yield* seedYardWithVehicles({ yard: jolietYard, vehicles: priorJoliet });
        yield* seedSourceCensusBaseline({
          source: "joliet",
          runId: "seed-joliet-retry",
          publishedAt: PRIOR_PUBLISHED_AT,
          accepted: 1,
          sha256: "3".repeat(64),
          yards: [{ code: "joliet", accepted: 1 }],
        });

        const sql = yield* SqlClient.SqlClient;
        const dbLayer = Layer.succeed(SqlClient.SqlClient, sql);
        const progressStore = createProgressStore(r2.bucket);
        const registered = getUnifiedEngineSource("joliet");

        if (registered === null) throw new Error("Expected joliet registered.");

        const makeRunner = () =>
          createUnifiedEngineChunkRunner({
            registered,
            bucket: r2.bucket,
            transports: createEngineTransportRegistry({ proxyAdapter }),
            loadPriorRun: () => loadEnginePriorRunSnapshot("joliet").pipe(Effect.provide(dbLayer)),
            sleep: () => Effect.void,
          });

        // Pass 1: inventory request drops -> RetryLater -> saved transient cooldown checkpoint.
        const pass1: SourceRunOutcome = yield* runSourceDailyIngestion({
          source: "joliet",
          day: DAY,
          runId: "run-joliet-retry-1",
          runner: makeRunner(),
          progressStore,
        });

        const [dayAfterPass1] = yield* listSourceDays(DAY);

        yield* sql`UPDATE inventory.ingestion_source_day
          SET last_started_at = last_started_at - 120000, last_completed_at = last_completed_at - 120000
          WHERE source = 'joliet' AND day = ${DAY}::date`;

        // Pass 2: healthy crawl -> MUST publish cleanly (not stripped by stale RetryLater yardIssues!).
        const pass2: SourceRunOutcome = yield* runSourceDailyIngestion({
          source: "joliet",
          day: DAY,
          runId: "run-joliet-retry-2",
          runner: makeRunner(),
          progressStore,
        });

        return { pass1, dayAfterPass1, pass2 };
      }).pipe(Effect.provide(db)),
    );

    expect(result.pass1.status).toBe("held");
    expect(isCheckpointResumeError(result.pass1.error ?? null)).toBe(true);
    expect(result.dayAfterPass1?.failedAttempts).toBe(0);
    expect(result.pass2.status).toBe("published");
    expect(result.pass2.accepted).toBe(1);
  });

  test("same-day legacy checkpoint triggers restart: true so engine publishes only engine cars without mixing legacy staged cars", async () => {
    const yard = makeTestYard("rustyhook", "rustyhook", "Rusty Hook");
    const legacyGhostVin = makeValidVin("1GHOST", 999);
    const engineVin = makeValidVin("1ENGIN", 1);

    const priorVehicles = [makeTestVehicle("rustyhook", yard.census, engineVin, 1)];

    const def: SourceDefinition<DemoRow> = {
      source: "rustyhook",
      yards: { kind: "static", yards: [yard.def] },
      site: {
        baseUrl: "https://rusty-cutover.test",
        platform: "test-cutover",
        transport: "http",
        limits: { spacingMs: documentedOverride(0, "Test fixture spacing.") },
      },
      start: () => ({
        pages: [
          {
            key: "list",
            kind: "listing",
            url: "https://rusty-cutover.test/list",
            expectedMime: "application/json",
            yardCode: yard.def.code,
          },
        ],
        initialState: undefined,
      }),
      read: (_page, body) => {
        const rows = Schema.decodeUnknownSync(DemoRowsJson)(body.body);

        return {
          cars: rows.map((row) => ({ yardCode: yard.def.code, identityKey: row.vin, row })),
          claimedTotal: { scope: "yard", count: rows.length },
        };
      },
      toVehicle: (row, y) =>
        VehicleResult.accepted({
          source: "rustyhook",
          vin: row.vin,
          year: row.year,
          make: row.make,
          model: row.model,
          color: row.color,
          stockNumber: row.stock,
          imageUrl: null,
          availableDate: row.availableDate,
          locationCode: y.code,
          locationName: y.name,
          locationCity: y.city,
          state: y.stateName,
          stateAbbr: y.state,
          lat: y.lat ?? 41.52,
          lng: y.lng ?? -88.05,
          section: null,
          row: "A1",
          space: null,
          detailsUrl: y.websiteUrl,
          partsUrl: null,
          pricesUrl: null,
          engine: null,
          trim: null,
          transmission: null,
        }),
    };

    const db = PgliteClient.layer({});
    const r2 = createMemoryR2Bucket();

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        yield* setupSchema;
        yield* seedYardWithVehicles({ yard: yard.census, vehicles: priorVehicles });
        yield* seedSourceCensusBaseline({
          source: "rustyhook",
          runId: "seed-cutover",
          publishedAt: PRIOR_PUBLISHED_AT,
          accepted: 1,
          sha256: "4".repeat(64),
          yards: [{ code: yard.def.code, accepted: 1 }],
        });

        // Pre-seed a paused same-day LEGACY checkpoint with a ghost vehicle and legacy cursor!
        yield* storeProgressCheckpoint(r2.bucket, {
          version: 1,
          source: "rustyhook",
          day: DAY,
          crawlStartedAt: NOW_MS - 60_000,
          cursor: { source: "rustyhook", phase: "legacy-page-2" },
          pagesProcessed: 1,
          raw: 1,
          processed: 1,
          rejected: 0,
          reportedDuplicates: 0,
          yards: [yard.census],
          vehicles: [makeTestVehicle("rustyhook", yard.census, legacyGhostVin, 999)],
          observed: [{ vin: legacyGhostVin, locationCode: yard.def.code }],
        });

        const sql = yield* SqlClient.SqlClient;
        const dbLayer = Layer.succeed(SqlClient.SqlClient, sql);

        const runner = createUnifiedEngineChunkRunner({
          registered: registerEngineSource(def),
          bucket: r2.bucket,
          transports: createEngineTransportRegistry({
            httpAdapter: {
              kind: "http",
              name: "cutover-http",
              send: (req) => {
                const body = JSON.stringify([
                  {
                    vin: engineVin,
                    year: 2016,
                    make: "Ford",
                    model: "Focus",
                    stock: "STK000001",
                    color: "Blue",
                    availableDate: DAY,
                  },
                ]);

                return Effect.succeed({
                  status: 200,
                  finalUrl: req.url,
                  headers: { "content-type": "application/json" },
                  body,
                  bytes: Buffer.byteLength(body),
                });
              },
            },
          }),
          loadPriorRun: () => loadEnginePriorRunSnapshot("rustyhook").pipe(Effect.provide(dbLayer)),
          sleep: () => Effect.void,
        });

        const outcome: SourceRunOutcome = yield* runSourceDailyIngestion({
          source: "rustyhook",
          day: DAY,
          runId: "run-cutover-engine",
          runner,
          progressStore: createProgressStore(r2.bucket),
        });

        const liveVins = (yield* sql<{ vin: string }>`SELECT vin FROM inventory.vehicle
            WHERE source = 'rustyhook' AND missing_since_at IS NULL ORDER BY vin`).map(
          (r) => r.vin,
        );

        return { outcome, liveVins };
      }).pipe(Effect.provide(db)),
    );

    expect(result.outcome.status).toBe("published");
    expect(result.outcome.accepted).toBe(1);
    expect(result.liveVins).toEqual([engineVin]);
    expect(result.liveVins).not.toContain(legacyGhostVin);
  });

  test("JOLIET_SOURCE with 700 ms remaining chunk wall budget pauses cleanly with Continue instead of holding the yard", async () => {
    const r2 = createMemoryR2Bucket();
    const registered = getUnifiedEngineSource("joliet");

    if (registered === null) throw new Error("Expected joliet registered.");

    const startTime = 1_700_000_000_000;
    let currentNow = startTime;
    let fetchCount = 0;

    const configJson = JSON.stringify({
      success: true,
      yard_info: { yard_id: "joliet_u_pull_it", status: "active" },
    });

    const proxyAdapter = createRemoteEngineFetchAdapter("proxy", (body) => {
      const req = Schema.decodeUnknownSync(EngineFetchPayloadJson)(body);
      fetchCount += 1;

      if (req.url === `${VINPLUS_API}/api/yard-info/joliet`) {
        // After page 1 completes, advance the clock so only 700 ms of the 180,000 ms chunk wall budget remain.
        currentNow = startTime + 179_300;

        return Effect.succeed({
          status: 200,
          text: JSON.stringify({
            ok: true,
            status: 200,
            finalUrl: req.url,
            headers: { "content-type": "application/json" },
            setCookies: [],
            body: configJson,
            bytes: Buffer.byteLength(configJson),
          }),
        });
      }

      return Effect.succeed({ status: 500, text: "should never fetch page 2 with <1000ms budget" });
    });

    const runner = createUnifiedEngineChunkRunner({
      registered,
      bucket: r2.bucket,
      transports: createEngineTransportRegistry({ proxyAdapter }),
      loadPriorRun: () =>
        Effect.succeed({
          priorCountsByYard: new Map([["joliet", 1]]),
          priorVehiclesByYard: new Map(),
        }),
      now: () => currentNow,
      sleep: () => Effect.void,
    });

    const chunk = await Effect.runPromise(
      runner.runChunk({
        source: "joliet",
        day: DAY,
        runId: "run-joliet-700ms",
      }),
    );

    expect(chunk.status).toBe("paused");
    expect(chunk.terminal).toBe(false);
    expect(chunk.pagesProcessed).toBe(1);
    expect(chunk.retryAfterMs).toBeUndefined();
    expect(chunk.yardIssues).toBeUndefined();
    expect(fetchCount).toBe(1);
  });

  test("transient DB error on engine resume surfaces HTTP 503 so census-driver preserves checkpoint and engine-parts without burning failed_attempts", async () => {
    const yard = makeTestYard("rustyhook", "rustyhook", "Rusty Hook");
    const vin1 = makeValidVin("1TRNS", 1);
    const vin2 = makeValidVin("1TRNS", 2);
    const priorVehicles = [makeTestVehicle("rustyhook", yard.census, vin1, 1)];

    const def: SourceDefinition<DemoRow> = {
      source: "rustyhook",
      yards: { kind: "static", yards: [yard.def] },
      site: {
        baseUrl: "https://transient-resume.test",
        platform: "test-transient",
        transport: "http",
        limits: {
          spacingMs: documentedOverride(0, "Test fixture spacing."),
          maxPagesPerChunk: documentedOverride(1, "One page per chunk for resume test."),
        },
      },
      start: () => ({
        pages: [
          {
            key: "p1",
            kind: "listing",
            url: "https://transient-resume.test/p1",
            expectedMime: "application/json",
            yardCode: yard.def.code,
          },
        ],
        initialState: undefined,
      }),
      read: (_page, body) => {
        const payload = Schema.decodeUnknownSync(DemoPageJson)(body.body);

        return {
          cars: payload.rows.map((row) => ({ yardCode: yard.def.code, identityKey: row.vin, row })),
          ...(payload.nextUrl && payload.nextKey
            ? {
                next: [
                  {
                    key: payload.nextKey,
                    kind: "listing" as const,
                    url: payload.nextUrl,
                    expectedMime: "application/json" as const,
                    yardCode: yard.def.code,
                  },
                ],
              }
            : undefined),
        };
      },
      toVehicle: (row, y) =>
        VehicleResult.accepted({
          source: "rustyhook",
          vin: row.vin,
          year: row.year,
          make: row.make,
          model: row.model,
          color: row.color,
          stockNumber: row.stock,
          imageUrl: null,
          availableDate: row.availableDate,
          locationCode: y.code,
          locationName: y.name,
          locationCity: y.city,
          state: y.stateName,
          stateAbbr: y.state,
          lat: y.lat ?? 41.52,
          lng: y.lng ?? -88.05,
          section: null,
          row: "A1",
          space: null,
          detailsUrl: y.websiteUrl,
          partsUrl: null,
          pricesUrl: null,
          engine: null,
          trim: null,
          transmission: null,
        }),
    };

    const db = PgliteClient.layer({});
    const r2 = createMemoryR2Bucket();

    const httpAdapter: TransportAdapter = {
      kind: "http",
      name: "transient-http",
      send: (req) => {
        const body = req.url.endsWith("/p1")
          ? JSON.stringify({
              rows: [
                {
                  vin: vin1,
                  year: 2016,
                  make: "Ford",
                  model: "Focus",
                  stock: "STK1",
                  color: "Blue",
                  availableDate: DAY,
                },
              ],
              nextKey: "p2",
              nextUrl: "https://transient-resume.test/p2",
            })
          : JSON.stringify({
              rows: [
                {
                  vin: vin2,
                  year: 2017,
                  make: "Honda",
                  model: "Civic",
                  stock: "STK2",
                  color: "Red",
                  availableDate: DAY,
                },
              ],
            });

        return Effect.succeed({
          status: 200,
          finalUrl: req.url,
          headers: { "content-type": "application/json" },
          body,
          bytes: Buffer.byteLength(body),
        });
      },
    };

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        yield* setupSchema;
        yield* seedYardWithVehicles({ yard: yard.census, vehicles: priorVehicles });
        yield* seedSourceCensusBaseline({
          source: "rustyhook",
          runId: "seed-transient",
          publishedAt: PRIOR_PUBLISHED_AT,
          accepted: 1,
          sha256: "5".repeat(64),
          yards: [{ code: yard.def.code, accepted: 1 }],
        });

        const sql = yield* SqlClient.SqlClient;
        const dbLayer = Layer.succeed(SqlClient.SqlClient, sql);
        const progressStore = createProgressStore(r2.bucket);
        const registered = registerEngineSource(def);

        // Tick 1: completes page 1 -> saves checkpoint + engine-parts/.
        const tick1: SourceRunOutcome = yield* runSourceDailyIngestion({
          source: "rustyhook",
          day: DAY,
          runId: "run-tr-1",
          runner: createUnifiedEngineChunkRunner({
            registered,
            bucket: r2.bucket,
            transports: createEngineTransportRegistry({ httpAdapter }),
            loadPriorRun: () =>
              loadEnginePriorRunSnapshot("rustyhook").pipe(Effect.provide(dbLayer)),
            sleep: () => Effect.void,
          }),
          deadlineMs: NOW_MS - 1,
          progressStore,
        });

        yield* sql`UPDATE inventory.ingestion_source_day
          SET last_started_at = last_started_at - 60000, last_completed_at = last_completed_at - 60000
          WHERE source = 'rustyhook' AND day = ${DAY}::date`;

        // Tick 2: transient DB error loading prior run -> must preserve checkpoint & 0 failed_attempts!
        const tick2: SourceRunOutcome = yield* runSourceDailyIngestion({
          source: "rustyhook",
          day: DAY,
          runId: "run-tr-2",
          runner: createUnifiedEngineChunkRunner({
            registered,
            bucket: r2.bucket,
            transports: createEngineTransportRegistry({ httpAdapter }),
            loadPriorRun: () =>
              Effect.fail({ message: "Simulated transient Hyperdrive timeout", transient: true }),
            sleep: () => Effect.void,
          }),
          progressStore,
        });

        const [dayAfterTick2] = yield* listSourceDays(DAY);

        const partsAfterTick2 = r2
          .keys()
          .filter((k) => k.startsWith(`engine-parts/${DAY}/rustyhook/`));

        yield* sql`UPDATE inventory.ingestion_source_day
          SET last_started_at = last_started_at - 60000, last_completed_at = last_completed_at - 60000
          WHERE source = 'rustyhook' AND day = ${DAY}::date`;

        // Tick 3: DB recovers -> resumes cleanly from preserved checkpoint & publishes both cars!
        const tick3: SourceRunOutcome = yield* runSourceDailyIngestion({
          source: "rustyhook",
          day: DAY,
          runId: "run-tr-3",
          runner: createUnifiedEngineChunkRunner({
            registered,
            bucket: r2.bucket,
            transports: createEngineTransportRegistry({ httpAdapter }),
            loadPriorRun: () =>
              loadEnginePriorRunSnapshot("rustyhook").pipe(Effect.provide(dbLayer)),
            sleep: () => Effect.void,
          }),
          progressStore,
        });

        return { tick1, tick2, dayAfterTick2, partsAfterTick2, tick3 };
      }).pipe(Effect.provide(db)),
    );

    expect(result.tick1.status).toBe("held");
    expect(result.tick2.status).toBe("held");
    expect(result.tick2.error).toBe(CHECKPOINT_RESUME_ERROR);
    expect(result.dayAfterTick2?.failedAttempts).toBe(0);
    expect(result.partsAfterTick2.length).toBeGreaterThan(0);
    expect(result.tick3.status).toBe("published");
    expect(result.tick3.accepted).toBe(2);
  });

  test("28s container cold start during warmup + 3s upstream fetch publishes joliet cleanly with 0 yard holds and 0 RetryLater", async () => {
    const db = PgliteClient.layer({});
    const r2 = createMemoryR2Bucket();
    const registered = getUnifiedEngineSource("joliet");

    if (registered === null) throw new Error("Expected joliet registered.");

    const vin1 = makeValidVin("1JOLW", 1);
    const vin2 = makeValidVin("1JOLW", 2);

    const startTime = NOW_MS;
    let currentNow = startTime;
    let warmups = 0;
    const observedStarts: number[] = [];

    const configJson = JSON.stringify({
      success: true,
      yard_info: { yard_id: "joliet_u_pull_it", status: "active" },
    });

    const html = [
      "<!doctype html><html><body>",
      "<footer>Joliet U-Pull-It 1014 E. Washington Street Joliet, IL 60433 (815) 723-3011</footer>",
      '<table class="table table-parts"><thead><tr>',
      "<th>Year</th><th>Make</th><th>Model</th><th>Stock#</th><th>Vehicle Row</th><th>Date Set in Yard</th>",
      "</tr></thead><tbody>",
      "<tr><td>2016</td><td>HONDA</td><td>CIVIC</td><td>STK075102</td><td>12</td><td>08.19.26</td></tr>",
      "<tr><td>2018</td><td>TOYOTA</td><td>CAMRY</td><td>STK075103</td><td>14</td><td>08.20.26</td></tr>",
      "</tbody></table></body></html>",
    ].join("");

    const searchJson = JSON.stringify({
      success: true,
      match_count: 2,
      matches: [
        {
          stock: "STK075102",
          year: 2016,
          yardLocation: "Joliet U-Pull-It",
          sourceSystem: "crush",
          vin: vin1,
          make: "HONDA",
          model: "CIVIC",
          color: "Silver",
          vehicleRow: "12",
          dateAdded: `${DAY}T09:00:00.000`,
        },
        {
          stock: "STK075103",
          year: 2018,
          yardLocation: "Joliet U-Pull-It",
          sourceSystem: "crush",
          vin: vin2,
          make: "TOYOTA",
          model: "CAMRY",
          color: "Blue",
          vehicleRow: "14",
          dateAdded: `${DAY}T11:30:00.000`,
        },
      ],
      search_criteria: {
        yard_id: "joliet_u_pull_it",
        year_min: 1886,
        year_max: 2100,
        make: null,
        model: null,
      },
    });

    const proxyAdapter = createRemoteEngineFetchAdapter("proxy", (body) => {
      const req = Schema.decodeUnknownSync(EngineFetchPayloadJson)(body);

      if (observedStarts.length === 0) {
        observedStarts.push(currentNow);
      }

      // Simulate a 3s upstream fetch (which would have exceeded 30s if 28s cold start ate page clock).
      currentNow += 3_000;

      const responseBody =
        req.url === `${VINPLUS_API}/api/yard-info/joliet`
          ? configJson
          : req.url === "https://www.jolietupullit.com/inventory"
            ? html
            : searchJson;

      const contentType =
        req.url === "https://www.jolietupullit.com/inventory"
          ? "text/html; charset=utf-8"
          : "application/json";

      return Effect.succeed({
        status: 200,
        text: JSON.stringify({
          ok: true,
          status: 200,
          finalUrl: req.url,
          headers: { "content-type": contentType },
          setCookies: [],
          body: responseBody,
          bytes: Buffer.byteLength(responseBody),
        }),
      });
    });

    const jolietYard: CensusYard = {
      source: "joliet",
      code: "joliet",
      name: "Joliet U-Pull-It",
      operator: "Joliet U-Pull-It",
      address: "1601 S Chicago St",
      city: "Joliet",
      state: "IL",
      postalCode: "60436",
      lat: 41.4981,
      lng: -88.0817,
      websiteUrl: "https://www.jolietupullit.com/inventory",
      phone: null,
      email: null,
    };

    const priorVehicles = [makeTestVehicle("joliet", jolietYard, vin1, 75102)];

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        yield* setupSchema;
        yield* seedYardWithVehicles({ yard: jolietYard, vehicles: priorVehicles });
        yield* seedSourceCensusBaseline({
          source: "joliet",
          runId: "seed-joliet-coldstart",
          publishedAt: PRIOR_PUBLISHED_AT,
          accepted: priorVehicles.length,
          sha256: "d".repeat(64),
          yards: [{ code: "joliet", accepted: priorVehicles.length }],
        });

        const sql = yield* SqlClient.SqlClient;
        const dbLayer = Layer.succeed(SqlClient.SqlClient, sql);
        const progressStore = createProgressStore(r2.bucket);

        const outcome: SourceRunOutcome = yield* runSourceDailyIngestion({
          source: "joliet",
          day: DAY,
          runId: "run-joliet-coldstart-ok",
          runner: createUnifiedEngineChunkRunner({
            registered,
            bucket: r2.bucket,
            transports: createEngineTransportRegistry({ proxyAdapter }),
            warmContainer: () =>
              Effect.sync(() => {
                warmups += 1;
                // Simulate a 28s Cloudflare Container cold start BEFORE runEngineChunk's clock starts.
                currentNow += 28_000;

                return { status: 200, text: JSON.stringify({ ready: true }) };
              }),
            loadPriorRun: () => loadEnginePriorRunSnapshot("joliet").pipe(Effect.provide(dbLayer)),
            now: () => currentNow,
            sleep: () => Effect.void,
          }),
          progressStore,
        });

        const liveRows = yield* sql<{ readonly vin: string }>`
          SELECT vin FROM inventory.vehicle WHERE source = 'joliet' AND missing_since_at IS NULL ORDER BY vin
        `;

        return { outcome, liveVins: liveRows.map((r) => r.vin) };
      }).pipe(Effect.provide(db)),
    );

    expect(result.outcome.status).toBe("published");
    expect(warmups).toBe(1);
    expect(observedStarts[0]).toBe(startTime + 28_000);
    expect(result.outcome.status).toBe("published");
    expect(result.outcome.accepted).toBe(2);
    expect(result.liveVins).toEqual([vin1, vin2].sort());

    // Warmup failure (503) returns clean Defer without holding the yard or starting page fetches.
    const failedWarmupRunner = createUnifiedEngineChunkRunner({
      registered,
      bucket: r2.bucket,
      transports: createEngineTransportRegistry({ proxyAdapter }),
      warmContainer: () => Effect.succeed({ status: 503, text: "container still booting" }),
      loadPriorRun: () =>
        Effect.succeed({
          priorCountsByYard: new Map([["joliet", 2]]),
          priorVehiclesByYard: new Map(),
        }),
      sleep: () => Effect.void,
    });

    const deferredChunk = await Effect.runPromise(
      failedWarmupRunner.runChunk({
        source: "joliet",
        day: DAY,
        runId: "run-joliet-warm-503",
      }),
    );

    expect(deferredChunk.status).toBe("paused");
    expect(deferredChunk.terminal).toBe(false);
    expect(deferredChunk.retryAfterMs).toBe(65_000);
    expect(deferredChunk.yardIssues).toBeUndefined();
    expect(deferredChunk.deferral?.status).toBe(503);

    // Mid-chunk container stall on /engine/fetch (never answers before deadline) maps to RateLimited -> Defer.
    const stalledProxyAdapter = createRemoteEngineFetchAdapter("proxy", () => Effect.never);

    const stalledExit = await Effect.runPromise(
      stalledProxyAdapter
        .send({
          url: `${VINPLUS_API}/api/yard-info/joliet`,
          method: "GET",
          headers: {},
          timeoutMs: 5_000,
          maxBodyBytes: 1024,
          signal: new AbortController().signal,
        })
        .pipe(Effect.result),
    );

    expect(Result.isFailure(stalledExit)).toBe(true);

    if (Result.isFailure(stalledExit)) {
      expect(stalledExit.failure._tag).toBe("RateLimited");
    }
  }, 15_000);

  test("derives engineValidated strictly from saved engine cursor: unsealed legacy crawl stays legacy, retried engine plan keeps flag", async () => {
    const db = PgliteClient.layer({});
    const yard = makeTestYard("rustyhook", "rustyhook", "Rusty Hook");

    // 21 prior cars -> 4 current cars is rejected by legacy sourceQuality() (<50% small-yard drop),
    // but allowed when engineValidated: true is derived from an engine cursor.
    const priorVehicles = Array.from({ length: 21 }, (_, idx) =>
      makeTestVehicle("rustyhook", yard.census, makeValidVin("1CURV", idx + 1), idx + 1),
    );

    const keptFour = priorVehicles.slice(0, 4);

    const legacyResult = await Effect.runPromise(
      Effect.gen(function* () {
        yield* setupSchema;
        yield* seedYardWithVehicles({ yard: yard.census, vehicles: priorVehicles });
        yield* seedSourceCensusBaseline({
          source: "rustyhook",
          runId: "seed-legacy-unsealed",
          publishedAt: PRIOR_PUBLISHED_AT,
          accepted: priorVehicles.length,
          sha256: "6".repeat(64),
          yards: [{ code: yard.def.code, accepted: priorVehicles.length }],
        });

        const r2 = createMemoryR2Bucket();
        const progressStore = createProgressStore(r2.bucket);

        // Save a finished but UNSEALED legacy checkpoint (UNPLACED_LOCATION forces resumedPublish = null,
        // and cursor is a legacy object without __unifiedEngine: 1).
        yield* progressStore.save({
          version: 1,
          source: "rustyhook",
          day: DAY,
          crawlStartedAt: NOW_MS - 10_000,
          cursor: { legacyOffset: 21 },
          pendingPublish: {
            source: "rustyhook",
            runId: "legacy-finished-run",
            day: DAY,
            closureSha256: "7".repeat(64),
          },
          pagesProcessed: 1,
          raw: keptFour.length,
          processed: keptFour.length,
          rejected: 0,
          reportedDuplicates: 0,
          yards: [yard.census],
          vehicles: keptFour,
          observed: [
            ...keptFour.map((v) => ({ vin: v.vin, locationCode: v.locationCode })),
            { vin: makeValidVin("1UNPL", 99), locationCode: UNPLACED_LOCATION },
          ],
          consecutiveCooldowns: 0,
        });

        const outcome: SourceRunOutcome = yield* runSourceDailyIngestion({
          source: "rustyhook",
          day: DAY,
          runId: "run-resume-unsealed-legacy",
          runner: {
            runChunk: () =>
              Effect.die(new Error("Should not call runner when pendingPublish is set")),
          },
          progressStore,
        });

        return outcome;
      }).pipe(Effect.provide(db)),
    );

    // Must NOT be stamped engineValidated: legacy sourceQuality rejects 21 -> 4 drop!
    expect(legacyResult.status).toBe("rejected");
    expect(legacyResult.error ?? "").toContain("floor");

    // Conversely, a retried finished UNIFIED-ENGINE checkpoint (saved by tick 1 when
    // publish defers on hard-deadline buffer, with cursor __unifiedEngine: 1) retains
    // engineValidated: true on tick 2 and publishes the small-yard 21 -> 4 drop cleanly!
    const engineRetryResult = await Effect.runPromise(
      Effect.gen(function* () {
        yield* setupSchema;
        yield* seedYardWithVehicles({ yard: yard.census, vehicles: priorVehicles });
        yield* seedSourceCensusBaseline({
          source: "rustyhook",
          runId: "seed-engine-retry",
          publishedAt: PRIOR_PUBLISHED_AT,
          accepted: priorVehicles.length,
          sha256: "a".repeat(64),
          yards: [{ code: yard.def.code, accepted: priorVehicles.length }],
        });

        const sql = yield* SqlClient.SqlClient;
        const dbLayer = Layer.succeed(SqlClient.SqlClient, sql);
        const r2 = createMemoryR2Bucket();
        const progressStore = createProgressStore(r2.bucket);

        const def: SourceDefinition<DemoRow> = {
          source: "rustyhook",
          yards: { kind: "static", yards: [yard.def] },
          site: {
            baseUrl: "https://engine-retry-plan.test",
            platform: "test-engine-retry",
            transport: "http",
            limits: {
              spacingMs: documentedOverride(0, "Test fixture spacing."),
            },
          },
          start: () => ({
            pages: [
              {
                key: "p1",
                kind: "listing",
                url: "https://engine-retry-plan.test/p1",
                expectedMime: "application/json",
                yardCode: yard.def.code,
              },
            ],
            initialState: undefined,
          }),
          read: (_page, body) => {
            const payload = Schema.decodeUnknownSync(DemoPageJson)(body.body);

            return {
              cars: payload.rows.map((row) => ({
                yardCode: yard.def.code,
                identityKey: row.vin,
                row,
              })),
            };
          },
          toVehicle: (row, y) =>
            VehicleResult.accepted({
              source: "rustyhook",
              vin: row.vin,
              year: row.year,
              make: row.make,
              model: row.model,
              sourceMake: row.make,
              sourceModel: row.model,
              color: row.color,
              stockNumber: row.stock,
              imageUrl: null,
              availableDate: row.availableDate,
              locationCode: y.code,
              locationName: y.name,
              locationCity: y.city,
              state: y.stateName,
              stateAbbr: y.state,
              lat: y.lat ?? 41.52,
              lng: y.lng ?? -88.05,
              section: null,
              row: "A1",
              space: null,
              detailsUrl: y.websiteUrl,
              partsUrl: null,
              pricesUrl: null,
              engine: null,
              trim: null,
              transmission: null,
            }),
        };

        const httpAdapter: TransportAdapter = {
          kind: "http",
          name: "test-engine-retry",
          send: (req) => {
            const body = JSON.stringify({
              rows: keptFour.map((v, idx) => ({
                vin: v.vin,
                year: v.year,
                make: v.make,
                model: v.model,
                stock: `STK${idx + 1}`,
                color: v.color,
                availableDate: DAY,
              })),
            });

            return Effect.succeed({
              status: 200,
              finalUrl: req.url,
              headers: { "content-type": "application/json" },
              body,
              bytes: Buffer.byteLength(body),
            });
          },
        };

        // Tick 1: completes unified-engine crawl, seals checkpoint (pendingPublish + __unifiedEngine cursor),
        // then defers before publishSourceCensus because hardDeadlineMs is inside publishHardDeadlineBufferMs.
        const tick1: SourceRunOutcome = yield* runSourceDailyIngestion({
          source: "rustyhook",
          day: DAY,
          runId: "engine-finished-run",
          runner: createUnifiedEngineChunkRunner({
            registered: registerEngineSource(def),
            bucket: r2.bucket,
            transports: createEngineTransportRegistry({ httpAdapter }),
            loadPriorRun: () =>
              loadEnginePriorRunSnapshot("rustyhook").pipe(Effect.provide(dbLayer)),
            sleep: () => Effect.void,
          }),
          hardDeadlineMs: Date.now() + 10_000,
          publishHardDeadlineBufferMs: 60_000,
          progressStore,
        });

        expect(tick1.status).toBe("held");

        yield* sql`UPDATE inventory.ingestion_source_day
          SET last_started_at = last_started_at - 60000, last_completed_at = last_completed_at - 60000
          WHERE source = 'rustyhook' AND day = ${DAY}::date`;

        // Tick 2: resumes pendingPublish without calling runner; derives engineValidated: true from saved cursor!
        const outcome: SourceRunOutcome = yield* runSourceDailyIngestion({
          source: "rustyhook",
          day: DAY,
          runId: "run-resume-engine-retry",
          runner: {
            runChunk: () =>
              Effect.die(new Error("Should not call runner when pendingPublish is set")),
          },
          progressStore,
        });

        return outcome;
      }).pipe(Effect.provide(db)),
    );

    expect(engineRetryResult.status).toBe("published");
    expect(engineRetryResult.accepted).toBe(4);
  }, 15_000);

  test("missing or corrupt R2 engine cursor/parts on resume trigger clean restart:true instead of infinite 503 loop", async () => {
    const db = PgliteClient.layer({});
    const yard = makeTestYard("rustyhook", "rustyhook", "Rusty Hook");
    const vin1 = makeValidVin("1MISS", 1);
    const vin2 = makeValidVin("1MISS", 2);
    const priorVehicles = [makeTestVehicle("rustyhook", yard.census, vin1, 1)];

    const def: SourceDefinition<DemoRow> = {
      source: "rustyhook",
      yards: { kind: "static", yards: [yard.def] },
      site: {
        baseUrl: "https://missing-r2.test",
        platform: "test-missing-r2",
        transport: "http",
        limits: {
          spacingMs: documentedOverride(0, "Test fixture spacing."),
          maxPagesPerChunk: documentedOverride(1, "One page per chunk to force R2 resume."),
        },
      },
      start: () => ({
        pages: [
          {
            key: "p1",
            kind: "listing",
            url: "https://missing-r2.test/p1",
            expectedMime: "application/json",
            yardCode: yard.def.code,
          },
        ],
        initialState: undefined,
      }),
      read: (_page, body) => {
        const payload = Schema.decodeUnknownSync(DemoPageJson)(body.body);

        return {
          cars: payload.rows.map((row) => ({ yardCode: yard.def.code, identityKey: row.vin, row })),
          ...(payload.nextUrl && payload.nextKey
            ? {
                next: [
                  {
                    key: payload.nextKey,
                    kind: "listing" as const,
                    url: payload.nextUrl,
                    expectedMime: "application/json" as const,
                    yardCode: yard.def.code,
                  },
                ],
              }
            : undefined),
        };
      },
      toVehicle: (row, y) =>
        VehicleResult.accepted({
          source: "rustyhook",
          vin: row.vin,
          year: row.year,
          make: row.make,
          model: row.model,
          sourceMake: row.make,
          sourceModel: row.model,
          color: row.color,
          stockNumber: row.stock,
          imageUrl: null,
          availableDate: row.availableDate,
          locationCode: y.code,
          locationName: y.name,
          locationCity: y.city,
          state: y.stateName,
          stateAbbr: y.state,
          lat: y.lat ?? 41.52,
          lng: y.lng ?? -88.05,
          section: null,
          row: "A1",
          space: null,
          detailsUrl: y.websiteUrl,
          partsUrl: null,
          pricesUrl: null,
          engine: null,
          trim: null,
          transmission: null,
        }),
    };

    const httpAdapter: TransportAdapter = {
      kind: "http",
      name: "test-missing-r2",
      send: (req) => {
        const body = req.url.endsWith("/p1")
          ? JSON.stringify({
              rows: [
                {
                  vin: vin1,
                  year: 2016,
                  make: "Honda",
                  model: "Civic",
                  stock: "STK1",
                  color: "Blue",
                  availableDate: DAY,
                },
              ],
              nextUrl: "https://missing-r2.test/p2",
              nextKey: "p2",
            })
          : JSON.stringify({
              rows: [
                {
                  vin: vin2,
                  year: 2017,
                  make: "Honda",
                  model: "Accord",
                  stock: "STK2",
                  color: "Red",
                  availableDate: DAY,
                },
              ],
            });

        return Effect.succeed({
          status: 200,
          finalUrl: req.url,
          headers: { "content-type": "application/json" },
          body,
          bytes: Buffer.byteLength(body),
        });
      },
    };

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        yield* setupSchema;
        yield* seedYardWithVehicles({ yard: yard.census, vehicles: priorVehicles });
        yield* seedSourceCensusBaseline({
          source: "rustyhook",
          runId: "seed-missing-r2",
          publishedAt: PRIOR_PUBLISHED_AT,
          accepted: 1,
          sha256: "8".repeat(64),
          yards: [{ code: yard.def.code, accepted: 1 }],
        });

        const sql = yield* SqlClient.SqlClient;
        const dbLayer = Layer.succeed(SqlClient.SqlClient, sql);
        const r2 = createMemoryR2Bucket();
        const progressStore = createProgressStore(r2.bucket);
        const registered = registerEngineSource(def);

        // Tick 1: writes engine cursor + vehicle part to R2 and pauses.
        const tick1: SourceRunOutcome = yield* runSourceDailyIngestion({
          source: "rustyhook",
          day: DAY,
          runId: "run-miss-1",
          runner: createUnifiedEngineChunkRunner({
            registered,
            bucket: r2.bucket,
            transports: createEngineTransportRegistry({ httpAdapter }),
            loadPriorRun: () =>
              loadEnginePriorRunSnapshot("rustyhook").pipe(Effect.provide(dbLayer)),
            sleep: () => Effect.void,
          }),
          deadlineMs: NOW_MS - 1,
          progressStore,
        });

        // Simulate missing R2 engine cursor object (e.g. lifecycle expiry or deletion).
        const deletedKeys: string[] = [];

        for (const key of r2.keys()) {
          if (key.startsWith(`engine-parts/${DAY}/rustyhook/`) && key.includes("cursor-")) {
            r2.store.delete(key);
            deletedKeys.push(key);
          }
        }

        yield* sql`UPDATE inventory.ingestion_source_day
          SET last_started_at = last_started_at - 60000, last_completed_at = last_completed_at - 60000
          WHERE source = 'rustyhook' AND day = ${DAY}::date`;

        // Tick 2: detects missing R2 cursor -> cleanly restarts fresh (restart: true) and publishes!
        const tick2: SourceRunOutcome = yield* runSourceDailyIngestion({
          source: "rustyhook",
          day: DAY,
          runId: "run-miss-2",
          runner: createUnifiedEngineChunkRunner({
            registered,
            bucket: r2.bucket,
            transports: createEngineTransportRegistry({ httpAdapter }),
            loadPriorRun: () =>
              loadEnginePriorRunSnapshot("rustyhook").pipe(Effect.provide(dbLayer)),
            sleep: () => Effect.void,
          }),
          progressStore,
        });

        // Also verify corrupt SHA-256 on an R2 cursor triggers clean restart directly via ChunkRunner.
        const r2Corrupt = createMemoryR2Bucket();

        const runner = createUnifiedEngineChunkRunner({
          registered,
          bucket: r2Corrupt.bucket,
          transports: createEngineTransportRegistry({ httpAdapter }),
          loadPriorRun: () =>
            Effect.succeed({
              priorCountsByYard: new Map([[yard.def.code, 1]]),
              priorVehiclesByYard: new Map(),
            }),
          sleep: () => Effect.void,
        });

        const firstChunk = yield* runner.runChunk({
          source: "rustyhook",
          day: DAY,
          runId: "run-corrupt-1",
        });

        for (const key of r2Corrupt.keys()) {
          if (key.includes("cursor-")) {
            r2Corrupt.store.set(key, new Uint8Array([0x01, 0x02, 0x03]));
          }
        }

        const recoveredChunk = yield* runner.runChunk({
          source: "rustyhook",
          day: DAY,
          runId: "run-corrupt-2",
          cursor: firstChunk.cursor,
        });

        return { tick1, deletedKeys, tick2, recoveredChunk };
      }).pipe(Effect.provide(db)),
    );

    expect(result.tick1.status).toBe("held");
    expect(result.deletedKeys.length).toBeGreaterThan(0);
    expect(result.tick2.status).toBe("published");
    expect(result.tick2.accepted).toBe(2);
    expect(result.recoveredChunk.status).toBe("paused");
    expect(result.recoveredChunk.restart).toBe(true);
    expect(result.recoveredChunk.pagesProcessed).toBe(1);
  });

  test("excludes KeptYard (held) yard duplicates from source-wide 25% duplicate cap so healthy yard A still publishes", async () => {
    const db = PgliteClient.layer({});
    const yardA = makeTestYard("rustyhook", "yard-a", "Healthy Yard A");
    const yardB = makeTestYard("rustyhook", "yard-b", "Held Yard B");

    const yardAVins = Array.from({ length: 10 }, (_, idx) => makeValidVin("1YRDA", idx + 1));
    const yardBVin = makeValidVin("1YRDB", 1);

    const priorA = yardAVins.map((vin, idx) =>
      makeTestVehicle("rustyhook", yardA.census, vin, idx + 1),
    );

    const priorB = [makeTestVehicle("rustyhook", yardB.census, yardBVin, 100)];

    interface MultiYardRow {
      readonly yardCode: string;
      readonly vin: string;
      readonly stock: number;
    }

    const MultiYardPageJson = Schema.fromJsonString(
      Schema.Struct({
        rows: Schema.Array(
          Schema.Struct({
            yardCode: Schema.String,
            vin: Schema.String,
            stock: Schema.Int,
          }),
        ),
      }),
    );

    const def: SourceDefinition<MultiYardRow> = {
      source: "rustyhook",
      yards: { kind: "static", yards: [yardA.def, yardB.def] },
      site: {
        baseUrl: "https://multi-dup.test",
        platform: "test-multi-dup",
        transport: "http",
        limits: {
          spacingMs: documentedOverride(0, "Test fixture spacing."),
        },
      },
      start: () => ({
        pages: [
          {
            key: "yard-a-p1",
            kind: "listing",
            url: "https://multi-dup.test/yard-a",
            expectedMime: "application/json",
            yardCode: yardA.def.code,
          },
          {
            key: "yard-b-p1",
            kind: "listing",
            url: "https://multi-dup.test/yard-b-1",
            expectedMime: "application/json",
            yardCode: yardB.def.code,
          },
          {
            key: "yard-b-p2-blocked",
            kind: "listing",
            url: "https://multi-dup.test/yard-b-2",
            expectedMime: "application/json",
            yardCode: yardB.def.code,
          },
        ],
        initialState: undefined,
      }),
      read: (_page, body) => {
        const payload = Schema.decodeUnknownSync(MultiYardPageJson)(body.body);

        return {
          cars: payload.rows.map((row) => ({
            yardCode: row.yardCode,
            identityKey: row.vin,
            row,
          })),
        };
      },
      toVehicle: (row) =>
        VehicleResult.accepted({
          ...makeTestVehicle(
            "rustyhook",
            row.yardCode === yardA.def.code ? yardA.census : yardB.census,
            row.vin,
            row.stock,
          ),
          sourceMake: "Honda",
          sourceModel: "Civic",
        }),
    };

    const httpAdapter: TransportAdapter = {
      kind: "http",
      name: "test-multi-dup",
      send: (req) => {
        if (req.url.endsWith("/yard-a")) {
          const body = JSON.stringify({
            rows: yardAVins.map((vin, idx) => ({
              yardCode: yardA.def.code,
              vin,
              stock: idx + 1,
            })),
          });

          return Effect.succeed({
            status: 200,
            finalUrl: req.url,
            headers: { "content-type": "application/json" },
            body,
            bytes: Buffer.byteLength(body),
          });
        }

        if (req.url.endsWith("/yard-b-1")) {
          // Emit 20 duplicate sightings of the same VIN in yard B (>60% duplicates if leaked into yard A!).
          const body = JSON.stringify({
            rows: Array.from({ length: 21 }, () => ({
              yardCode: yardB.def.code,
              vin: yardBVin,
              stock: 100,
            })),
          });

          return Effect.succeed({
            status: 200,
            finalUrl: req.url,
            headers: { "content-type": "application/json" },
            body,
            bytes: Buffer.byteLength(body),
          });
        }

        // Second page of yard B fails with HTTP 403 -> yard B becomes KeptYard!
        return Effect.fail(
          TransportFailure.HttpError({
            status: 403,
            url: req.url,
            detail: "Yard B page 2 blocked",
          }),
        );
      },
    };

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        yield* setupSchema;
        yield* seedYardWithVehicles({ yard: yardA.census, vehicles: priorA });
        yield* seedYardWithVehicles({ yard: yardB.census, vehicles: priorB });
        yield* seedSourceCensusBaseline({
          source: "rustyhook",
          runId: "seed-multi-dup",
          publishedAt: PRIOR_PUBLISHED_AT,
          accepted: priorA.length + priorB.length,
          sha256: "9".repeat(64),
          yards: [
            { code: yardA.def.code, accepted: priorA.length },
            { code: yardB.def.code, accepted: priorB.length },
          ],
        });

        const sql = yield* SqlClient.SqlClient;
        const dbLayer = Layer.succeed(SqlClient.SqlClient, sql);
        const r2 = createMemoryR2Bucket();
        const progressStore = createProgressStore(r2.bucket);

        const outcome: SourceRunOutcome = yield* runSourceDailyIngestion({
          source: "rustyhook",
          day: DAY,
          runId: "run-multi-dup",
          runner: createUnifiedEngineChunkRunner({
            registered: registerEngineSource(def),
            bucket: r2.bucket,
            transports: createEngineTransportRegistry({ httpAdapter }),
            loadPriorRun: () =>
              loadEnginePriorRunSnapshot("rustyhook").pipe(Effect.provide(dbLayer)),
            sleep: () => Effect.void,
          }),
          progressStore,
        });

        const liveRows = yield* sql<{ readonly location_code: string; readonly vin: string }>`
          SELECT location_code, vin FROM inventory.vehicle WHERE source = 'rustyhook' AND missing_since_at IS NULL
        `;

        return { outcome, liveRows };
      }).pipe(Effect.provide(db)),
    );

    expect(result.outcome.status).toBe("published");
    expect(result.outcome.accepted).toBe(10);
    // Yard A published all 10 healthy vehicles, and Yard B's prior vehicle is preserved!
    expect(result.liveRows.filter((r) => r.location_code === yardA.def.code)).toHaveLength(10);
    expect(result.liveRows.filter((r) => r.location_code === yardB.def.code)).toHaveLength(1);
  });
});

describe("First live cutover group (alshned, rustyhook, calton)", () => {
  const ALSHNED_ORIGIN = "https://alshnedauto.com";

  const ALSHNED_FOOTER =
    "<footer>Alshned Auto Parts | 1231 Hayes Blvd suite b, Bristol, Pennsylvania 19007, United States | +1 267-818-9509</footer>";

  const makeAlshnedDoc = (canonical: string, inner: string) =>
    `<!doctype html><html><head><link rel="canonical" href="${canonical}"></head><body>${inner}${ALSHNED_FOOTER}</body></html>`;

  const makeAlshnedContact = () =>
    makeAlshnedDoc(
      `${ALSHNED_ORIGIN}/pages/contact`,
      "<main>1231 Hayes Blvd suite b, Bristol, Pennsylvania 19007, United States</main>",
    );

  const makeAlshnedCatalog = (
    cards: readonly { readonly handle: string; readonly title: string; readonly vendor: string }[],
  ) =>
    makeAlshnedDoc(
      `${ALSHNED_ORIGIN}/collections/new-arrivals-1`,
      `<span id="ProductCount">${cards.length} products</span><span id="ProductCountDesktop">${cards.length} products</span><ul id="product-grid">${cards
        .map(
          (c) =>
            `<li class="grid__item"><a href="/products/${c.handle}">img</a><h3>${c.title}</h3><a href="/products/${c.handle}"><h3>${c.title}</h3></a><div class="caption-with-letter-spacing">${c.vendor}</div></li>`,
        )
        .join("")}</ul>`,
    );

  const makeAlshnedDetail = (input: {
    readonly handle: string;
    readonly title: string;
    readonly vendor: string;
    readonly vin: string;
    readonly jsonVin?: string;
    readonly stock?: string;
  }) => {
    const url = `${ALSHNED_ORIGIN}/products/${input.handle}`;

    const jsonLd = JSON.stringify({
      "@type": "Product",
      name: input.title,
      url,
      description: `VIN: ${input.jsonVin ?? input.vin}\nExterior Color: Black`,
      brand: { name: input.vendor },
      image: [`${ALSHNED_ORIGIN}/cdn/shop/files/${input.handle}.jpg?v=12345`],
      offers: [
        {
          availability: "https://schema.org/InStock",
          url: `${url}?variant=1`,
          sku: input.stock ?? "SKU-1",
        },
      ],
    });

    return makeAlshnedDoc(
      url,
      `<script type="application/ld+json">${jsonLd}</script><div class="product__description"><h2>${input.title}</h2>\n<p>VIN: ${input.vin}<br>Exterior Color: Black<br>Engine: 3.6L V6<br>Transmission: Automatic</p></div>`,
    );
  };

  test("alshned routes via HTTP worker /engine/fetch with bot UA + followRedirects:false, defers 503 cleanly, and publishes Bristol through publishSourceCensus", async () => {
    const alshnedYard: CensusYard = {
      source: "alshned",
      code: "bristol",
      name: "Alshned Auto Parts - Bristol",
      operator: "Alshned Auto Parts",
      address: "1231 Hayes Blvd suite b",
      city: "Bristol",
      state: "PA",
      postalCode: "19007",
      lat: 40.120438479353,
      lng: -74.856847323102,
      websiteUrl: ALSHNED_ORIGIN,
      phone: "2678189509",
      email: null,
    };

    const continuingVin = "1G4ZP5SS8HU100001";
    const departedVin = "1HGCV1F34JA100009";

    const card = {
      handle: "donor-vehicle-2017-buick-lacrosse-black",
      title: "Donor vehicle 2017 Buick LaCrosse Black",
      vendor: "Buick",
    };

    const pagesByUrl = new Map<string, string>([
      [`${ALSHNED_ORIGIN}/pages/contact`, makeAlshnedContact()],
      [`${ALSHNED_ORIGIN}/collections/new-arrivals-1`, makeAlshnedCatalog([card])],
      [
        `${ALSHNED_ORIGIN}/products/${card.handle}`,
        makeAlshnedDetail({ ...card, vin: continuingVin, stock: "AL-1001" }),
      ],
    ]);

    const priorVehicles = [
      makeTestVehicle("alshned", alshnedYard, continuingVin, 1, {
        year: 2017,
        make: "Buick",
        model: "LaCrosse Black",
      }),
      makeTestVehicle("alshned", alshnedYard, departedVin, 2, {
        year: 2018,
        make: "Honda",
        model: "Accord",
      }),
    ];

    const httpFetchCalls: Array<{
      readonly url: string;
      readonly transport: string;
      readonly followRedirects: boolean | undefined;
      readonly userAgent: string | undefined;
      readonly sessionId: string | undefined;
    }> = [];

    const containerCalls: string[] = [];
    const legacyCalls: string[] = [];
    const stoppedSlots: string[] = [];

    const db = PgliteClient.layer({});
    const r2 = createMemoryR2Bucket();

    const configLayer = ConfigProvider.layer(
      ConfigProvider.fromUnknown({
        INGESTION_CONTAINER_SECRET: "test-secret",
        INGESTION_ENABLED_SOURCES: "alshned",
      }),
    );

    const passResult = await Effect.runPromise(
      Effect.gen(function* () {
        yield* setupSchema;
        yield* seedYardWithVehicles({ yard: alshnedYard, vehicles: priorVehicles });
        yield* seedSourceCensusBaseline({
          source: "alshned",
          runId: "seed-alshned",
          publishedAt: PRIOR_PUBLISHED_AT,
          accepted: priorVehicles.length,
          sha256: "a".repeat(64),
          yards: [{ code: "bristol", accepted: priorVehicles.length }],
        });

        const sql = yield* SqlClient.SqlClient;
        const dbLayer = Layer.succeed(SqlClient.SqlClient, sql);

        const pass = yield* runDuePass(
          { day: DAY, requestedSources: ["alshned"], republish: false },
          dbLayer,
          () => {
            legacyCalls.push("http");

            return Effect.succeed({ status: 500, text: "unexpected legacy http" });
          },
          () => {
            legacyCalls.push("container");

            return Effect.succeed({ status: 500, text: "unexpected legacy container" });
          },
          (slotName) =>
            Effect.sync(() => {
              stoppedSlots.push(slotName);
            }),
          () => Effect.void,
          () => Effect.void,
          () => Effect.succeed(true),
          () => Effect.succeed({ status: "missing" as const }),
          (source) => createSourceProgressStore(r2.bucket, source),
          { load: () => Effect.succeed({ status: "missing" as const }), save: () => Effect.void },
          {
            load: () => Effect.succeed({ status: "missing" as const }),
            merge: () => Effect.void,
            reserve: () => Effect.void,
          },
          { load: () => Effect.succeed([]), merge: () => Effect.void },
          { load: () => Effect.succeed({ status: "missing" as const }), merge: () => Effect.void },
          { load: () => Effect.succeed({}), save: () => Effect.void },
          () => Effect.succeed({}),
          () => Effect.void,
          () => Effect.succeed(false),
          {
            saveCensus: publishSourceCensus,
            engineBucket: r2.bucket,
            engineSleep: () => Effect.void,
            callContainerHealth: (slotName) => {
              containerCalls.push(`health:${slotName}`);

              return Effect.succeed({ status: 500, text: "alshned must not warm container" });
            },
            callContainerEngineFetch: (slotName) => {
              containerCalls.push(`fetch:${slotName}`);

              return Effect.succeed({ status: 500, text: "alshned must not use container" });
            },
            callHttpWorkerEngineFetch: (body) => {
              const req = Schema.decodeUnknownSync(EngineFetchPayloadJson)(body);

              httpFetchCalls.push({
                url: req.url,
                transport: req.transport,
                followRedirects: req.followRedirects,
                userAgent: req.headers?.["user-agent"],
                sessionId: req.sessionId,
              });

              const html = pagesByUrl.get(req.url) ?? "";

              return Effect.succeed({
                status: 200,
                text: JSON.stringify({
                  ok: true,
                  status: 200,
                  finalUrl: req.url,
                  headers: { "content-type": "text/html; charset=utf-8" },
                  setCookies: [],
                  body: html,
                  bodyEncoding: "utf8",
                  bytes: Buffer.byteLength(html),
                }),
              });
            },
          },
        );

        const liveRows = yield* sql<{ readonly vin: string; readonly location_code: string }>`
          SELECT vin, location_code FROM inventory.vehicle
          WHERE source = 'alshned' AND missing_since_at IS NULL
          ORDER BY vin`;

        const departures = yield* sql<{ readonly vin: string }>`
          SELECT vin FROM inventory.vehicle_departure WHERE source = 'alshned'`;

        return { pass, liveRows, departures, r2Keys: r2.keys() };
      }).pipe(Effect.provide(Layer.mergeAll(db, configLayer))),
    );

    const outcome = passResult.pass.outcomes.find((o) => o.source === "alshned");
    expect(outcome?.status).toBe("published");
    expect(outcome?.accepted).toBe(1);
    expect(passResult.liveRows).toEqual([{ vin: continuingVin, location_code: "bristol" }]);
    expect(passResult.departures).toEqual([{ vin: departedVin }]);
    expect(passResult.r2Keys.filter((k) => k.startsWith(`engine-parts/${DAY}/alshned/`))).toEqual(
      [],
    );

    // Pure HTTP worker routing only: zero container calls, zero legacy calls, exact bot UA + followRedirects:false.
    expect(containerCalls).toEqual([]);
    expect(legacyCalls).toEqual([]);
    expect(stoppedSlots).toEqual([]);
    expect(httpFetchCalls).toHaveLength(3);
    expect(httpFetchCalls.every((c) => c.transport === "http")).toBe(true);
    expect(httpFetchCalls.every((c) => c.followRedirects === false)).toBe(true);
    expect(httpFetchCalls.every((c) => c.userAgent === "JunkyardIndex/1.0")).toBe(true);
    expect(httpFetchCalls.every((c) => c.sessionId === undefined)).toBe(true);

    // Verify 503 deferral (deferrableStatuses: [503]) preserves 0 failed_attempts on alshned.
    const registered = getUnifiedEngineSource("alshned");
    expect(registered).not.toBeNull();

    if (registered === null) throw new Error("Expected alshned registered.");

    const deferR2 = createMemoryR2Bucket();

    const deferAdapter = createRemoteEngineFetchAdapter("http", (body) => {
      const req = Schema.decodeUnknownSync(EngineFetchPayloadJson)(body);

      return Effect.succeed({
        status: 200,
        text: JSON.stringify({
          ok: true,
          status: 503,
          finalUrl: req.url,
          headers: { "content-type": "text/html" },
          setCookies: [],
          body: "Service Unavailable",
          bodyEncoding: "utf8",
          bytes: 19,
        }),
      });
    });

    const deferChunk = await Effect.runPromise(
      createUnifiedEngineChunkRunner({
        registered,
        bucket: deferR2.bucket,
        transports: createEngineTransportRegistry({ httpAdapter: deferAdapter }),
        loadPriorRun: () =>
          Effect.succeed({
            priorCountsByYard: new Map([["bristol", 47]]),
            priorVehiclesByYard: new Map(),
          }),
        sleep: () => Effect.void,
      }).runChunk({
        source: "alshned",
        day: DAY,
        runId: "run-alshned-503-defer",
      }),
    );

    expect(deferChunk.status).toBe("paused");
    expect(deferChunk.terminal).toBe(false);
    expect(deferChunk.retryAfterMs).toBeGreaterThanOrEqual(60_000);
    expect(deferChunk.deferral?.kind).toBe("transient");
  }, 20_000);

  test("rustyhook routes via HTTP worker /engine/fetch, defers 403 cleanly, and publishes a 1-page 4-car catalog over 21 prior cars through publishSourceCensus", async () => {
    const RUSTY_ORIGIN = "http://salvage.rustyhooktowing.com";

    const RUSTY_HEADER =
      "<div>Rusty Hook Auto Salvage in Pittsburgh 3015 Mt. Troy Rd. Pittsburgh, PA 15212</div><div>Pittsburgh Yard Loose Parts</div>";

    const rustyYard: CensusYard = {
      source: "rustyhook",
      code: "pittsburgh",
      name: "Rusty Hook Auto Salvage Pittsburgh",
      operator: "Rusty Hook Auto Salvage",
      address: "3015 Mt. Troy Rd.",
      city: "Pittsburgh",
      state: "PA",
      postalCode: "15212",
      lat: 40.47834,
      lng: -79.98681,
      websiteUrl: `${RUSTY_ORIGIN}/`,
      phone: "412-657-9522",
      email: null,
    };

    const priorVehicles = Array.from({ length: 21 }, (_, idx) =>
      makeTestVehicle("rustyhook", rustyYard, makeValidVin("1RHKP", idx + 1), idx + 1, {
        year: 2016,
        make: "Ford",
        model: "Focus",
      }),
    );

    // Part 1: Verify runDuePass routes rustyhook through HTTP worker /engine/fetch and defers HTTP 403 with 0 failed_attempts.
    const dbDefer = PgliteClient.layer({});
    const r2Defer = createMemoryR2Bucket();

    const httpCalls: Array<{
      readonly url: string;
      readonly transport: string;
      readonly followRedirects: boolean | undefined;
    }> = [];

    const containerCalls: string[] = [];
    const legacyCalls: string[] = [];

    const configLayer = ConfigProvider.layer(
      ConfigProvider.fromUnknown({
        INGESTION_CONTAINER_SECRET: "test-secret",
        INGESTION_ENABLED_SOURCES: "rustyhook",
      }),
    );

    const deferPass = await Effect.runPromise(
      Effect.gen(function* () {
        yield* setupSchema;
        yield* seedYardWithVehicles({ yard: rustyYard, vehicles: priorVehicles });
        yield* seedSourceCensusBaseline({
          source: "rustyhook",
          runId: "seed-rustyhook-403",
          publishedAt: PRIOR_PUBLISHED_AT,
          accepted: priorVehicles.length,
          sha256: "b".repeat(64),
          yards: [{ code: "pittsburgh", accepted: priorVehicles.length }],
        });

        const sql = yield* SqlClient.SqlClient;
        const dbLayer = Layer.succeed(SqlClient.SqlClient, sql);

        const pass = yield* runDuePass(
          { day: DAY, requestedSources: ["rustyhook"], republish: false },
          dbLayer,
          () => {
            legacyCalls.push("http");

            return Effect.succeed({ status: 500, text: "unexpected legacy http" });
          },
          () => {
            legacyCalls.push("container");

            return Effect.succeed({ status: 500, text: "unexpected legacy container" });
          },
          () => Effect.void,
          () => Effect.void,
          () => Effect.void,
          () => Effect.succeed(true),
          () => Effect.succeed({ status: "missing" as const }),
          (source) => createSourceProgressStore(r2Defer.bucket, source),
          { load: () => Effect.succeed({ status: "missing" as const }), save: () => Effect.void },
          {
            load: () => Effect.succeed({ status: "missing" as const }),
            merge: () => Effect.void,
            reserve: () => Effect.void,
          },
          { load: () => Effect.succeed([]), merge: () => Effect.void },
          { load: () => Effect.succeed({ status: "missing" as const }), merge: () => Effect.void },
          { load: () => Effect.succeed({}), save: () => Effect.void },
          () => Effect.succeed({}),
          () => Effect.void,
          () => Effect.succeed(false),
          {
            saveCensus: publishSourceCensus,
            engineBucket: r2Defer.bucket,
            engineSleep: () => Effect.void,
            callContainerHealth: () => {
              containerCalls.push("health");

              return Effect.succeed({ status: 500, text: "rustyhook must not warm container" });
            },
            callContainerEngineFetch: () => {
              containerCalls.push("fetch");

              return Effect.succeed({ status: 500, text: "rustyhook must not use container" });
            },
            callHttpWorkerEngineFetch: (body) => {
              const req = Schema.decodeUnknownSync(EngineFetchPayloadJson)(body);

              httpCalls.push({
                url: req.url,
                transport: req.transport,
                followRedirects: req.followRedirects,
              });

              return Effect.succeed({
                status: 200,
                text: JSON.stringify({
                  ok: true,
                  status: 403,
                  finalUrl: req.url,
                  headers: { "content-type": "text/html" },
                  setCookies: [],
                  body: "Forbidden",
                  bodyEncoding: "utf8",
                  bytes: 9,
                }),
              });
            },
          },
        );

        const [dayRow] = yield* listSourceDays(DAY);

        return { pass, dayRow };
      }).pipe(Effect.provide(Layer.mergeAll(dbDefer, configLayer))),
    );

    const deferOutcome = deferPass.pass.outcomes.find((o) => o.source === "rustyhook");
    expect(deferOutcome?.status).toBe("held");
    expect(isCheckpointResumeError(deferOutcome?.error ?? null)).toBe(true);
    expect(deferPass.dayRow?.failedAttempts).toBe(0);
    expect(containerCalls).toEqual([]);
    expect(legacyCalls).toEqual([]);
    expect(httpCalls).toEqual([
      { url: `${RUSTY_ORIGIN}/`, transport: "http", followRedirects: false },
    ]);

    // Part 2: 1-page 4-car catalog (no pagination headers) publishes cleanly over 21 prior cars.
    const fourLive = priorVehicles.slice(0, 4);

    const catalogHtml = `<html><body>${RUSTY_HEADER}${fourLive
      .map(
        (_, idx) => `<h3><a href="index.php?E=Detail&amp;ID=${3 - idx}">2016 Ford Focus</a></h3>`,
      )
      .join("")}</body></html>`;

    const detailByUrl = new Map<string, string>(
      fourLive.map((v, idx) => {
        const id = 3 - idx;

        const rows = [
          ["VIN", v.vin],
          ["Stock Number", `RH-${id}`],
          ["Year", "2016"],
          ["Make", "Ford"],
          ["Model", "Focus"],
          ["Exterior Color", "Blue"],
          ["Engine", "2.0L"],
          ["Transmission", "Auto"],
          ["Car Notes", "Parting out cleanly."],
        ]
          .map(([k, val]) => `<tr><td><h3>${k}</h3></td></tr><tr><td>${val}</td></tr>`)
          .join("");

        return [
          `${RUSTY_ORIGIN}/index.php?E=Detail&ID=${id}`,
          `<html><body>${RUSTY_HEADER}<h2>2016 Ford Focus</h2><table>${rows}</table><img src="Salvage/${v.vin}/Images/Main.jpg"></body></html>`,
        ];
      }),
    );

    const dbPub = PgliteClient.layer({});
    const r2Pub = createMemoryR2Bucket();
    const registered = getUnifiedEngineSource("rustyhook");
    expect(registered).not.toBeNull();

    if (registered === null) throw new Error("Expected rustyhook registered.");

    const httpAdapter = createRemoteEngineFetchAdapter("http", (body) => {
      const req = Schema.decodeUnknownSync(EngineFetchPayloadJson)(body);
      expect(req.transport).toBe("http");
      expect(req.followRedirects).toBe(false);

      const html = req.url === `${RUSTY_ORIGIN}/` ? catalogHtml : (detailByUrl.get(req.url) ?? "");

      return Effect.succeed({
        status: 200,
        text: JSON.stringify({
          ok: true,
          status: 200,
          finalUrl: req.url,
          headers: { "content-type": "text/html; charset=utf-8" },
          setCookies: [],
          body: html,
          bodyEncoding: "utf8",
          bytes: Buffer.byteLength(html),
        }),
      });
    });

    const pubResult = await Effect.runPromise(
      Effect.gen(function* () {
        yield* setupSchema;
        yield* seedYardWithVehicles({ yard: rustyYard, vehicles: priorVehicles });
        yield* seedSourceCensusBaseline({
          source: "rustyhook",
          runId: "seed-rustyhook-pub",
          publishedAt: PRIOR_PUBLISHED_AT,
          accepted: priorVehicles.length,
          sha256: "c".repeat(64),
          yards: [{ code: "pittsburgh", accepted: priorVehicles.length }],
        });

        const sql = yield* SqlClient.SqlClient;
        const dbLayer = Layer.succeed(SqlClient.SqlClient, sql);

        const outcome: SourceRunOutcome = yield* runSourceDailyIngestion({
          source: "rustyhook",
          day: DAY,
          runId: "run-rustyhook-4car",
          runner: createUnifiedEngineChunkRunner({
            registered,
            bucket: r2Pub.bucket,
            transports: createEngineTransportRegistry({ httpAdapter }),
            loadPriorRun: () =>
              loadEnginePriorRunSnapshot("rustyhook").pipe(Effect.provide(dbLayer)),
            sleep: () => Effect.void,
          }),
          progressStore: createSourceProgressStore(r2Pub.bucket, "rustyhook"),
        });

        const liveRows = yield* sql<{ readonly vin: string; readonly location_code: string }>`
          SELECT vin, location_code FROM inventory.vehicle
          WHERE source = 'rustyhook' AND missing_since_at IS NULL
          ORDER BY vin`;

        const departures = yield* sql<{ readonly vin: string }>`
          SELECT vin FROM inventory.vehicle_departure WHERE source = 'rustyhook'`;

        return { outcome, liveRows, departures, r2Keys: r2Pub.keys() };
      }).pipe(Effect.provide(dbPub)),
    );

    expect(pubResult.outcome.status).toBe("published");
    expect(pubResult.outcome.accepted).toBe(4);
    expect(pubResult.liveRows.map((r) => r.vin)).toEqual(fourLive.map((v) => v.vin).sort());
    expect(pubResult.liveRows.every((r) => r.location_code === "pittsburgh")).toBe(true);
    expect(pubResult.departures).toHaveLength(17);
    expect(pubResult.r2Keys.filter((k) => k.startsWith(`engine-parts/${DAY}/rustyhook/`))).toEqual(
      [],
    );
  }, 20_000);

  test("calton routes via pool-large container proxy + warmup without touching legacy terminal cursors, streams R2 parts, and publishes >=4,183 vehicles cleanly", async () => {
    expect(MAX_WORKER_ENGINE_PRIOR_VEHICLES).toBe(15_000);

    const CALTON_ORIGIN = "https://caltonautoparts.com";

    const caltonDoc = (path: string, body: string) =>
      `<!doctype html><html><head><link rel="canonical" href="${CALTON_ORIGIN}${path}" /><script>var urgid='MM28';</script></head><body><div>Calton Auto Parts Recyclers 7491 Washington Blvd Elkridge MD 21075</div>${body}</body></html>`;

    const caltonCard = (stock: string, vin: string, model: string) => {
      const href = `${CALTON_ORIGIN}/parts/CHEVROLET/${model}/${stock}/2012`;
      const img = `https://da8h1v3w8q6n5.cloudfront.net/mm28/images/${stock}/${stock}_1.jpg`;

      return `<div id="${stock}" class="aps-la-card-premium"><div class="aps-la-img-wrap-premium"><img src="${img}" class="aps-la-img-premium" /></div><a href="${href}" class="aps-la-card-link-premium"><div class="aps-la-content-premium aps-la-car-details"><h3 class="aps-la-title-premium">CHEVROLET ${model}</h3><p class="aps-la-subtitle-premium--vin">VIN: ${vin}</p><div class="aps-la-right-val-premium"><span class="aps-la-field-label">Year</span>2012</div><div class="aps-la-stat-premium aps-la-stat--stock"><div class="aps-la-stat-label">Stock</div><div class="aps-la-stat-value">${stock}</div></div></div></a><a href="${href}" class="aps-la-parts-btn">See Parts</a></div>`;
    };

    const caltonYard: CensusYard = {
      source: "calton",
      code: "elkridge",
      name: "Calton Auto Parts Recyclers",
      operator: "Calton Auto Parts Recyclers",
      address: "7491 Washington Blvd",
      city: "Elkridge",
      state: "MD",
      postalCode: "21075",
      lat: 39.1794853,
      lng: -76.7697906,
      websiteUrl: `${CALTON_ORIGIN}/`,
      phone: "410-799-1320",
      email: null,
    };

    // Part 1: Verify runDuePass assigns calton to pool-large-1, warms container first,
    // forwards proxy transport + sticky session + Referer/Sec-Fetch-Site headers, stops slot,
    // and never touches legacy loadPreviousCursorRecord or saveTerminalCursor.
    const dbPass = PgliteClient.layer({});
    const r2Pass = createMemoryR2Bucket();
    const events: string[] = [];
    const seenSessionIds = new Set<string>();

    const proxyHeaders: Array<{
      readonly referer: string | undefined;
      readonly secFetchSite: string | undefined;
    }> = [];

    let legacyTerminalLoads = 0;
    let legacyTerminalSaves = 0;
    const legacyCalls: string[] = [];
    const httpEngineCalls: string[] = [];

    const configLayer = ConfigProvider.layer(
      ConfigProvider.fromUnknown({
        INGESTION_CONTAINER_SECRET: "test-secret",
        INGESTION_ENABLED_SOURCES: "calton",
      }),
    );

    const passCheck = await Effect.runPromise(
      Effect.gen(function* () {
        yield* setupSchema;
        yield* seedYardWithVehicles({
          yard: caltonYard,
          vehicles: [makeTestVehicle("calton", caltonYard, makeValidVin("1CALP", 1), 1)],
        });
        yield* seedSourceCensusBaseline({
          source: "calton",
          runId: "seed-calton-pass",
          publishedAt: PRIOR_PUBLISHED_AT,
          accepted: 1,
          sha256: "d".repeat(64),
          yards: [{ code: "elkridge", accepted: 1 }],
        });

        const sql = yield* SqlClient.SqlClient;
        const dbLayer = Layer.succeed(SqlClient.SqlClient, sql);

        const pass = yield* runDuePass(
          { day: DAY, requestedSources: ["calton"], republish: false },
          dbLayer,
          () => {
            legacyCalls.push("http");

            return Effect.succeed({ status: 500, text: "unexpected legacy http" });
          },
          () => {
            legacyCalls.push("container");

            return Effect.succeed({ status: 500, text: "unexpected legacy container" });
          },
          (slotName) =>
            Effect.sync(() => {
              events.push(`stop:${slotName}`);
            }),
          () => Effect.void,
          () => Effect.void,
          () =>
            Effect.sync(() => {
              legacyTerminalSaves += 1;

              return true;
            }),
          () =>
            Effect.sync(() => {
              legacyTerminalLoads += 1;

              return { status: "missing" as const };
            }),
          (source) => createSourceProgressStore(r2Pass.bucket, source),
          { load: () => Effect.succeed({ status: "missing" as const }), save: () => Effect.void },
          {
            load: () => Effect.succeed({ status: "missing" as const }),
            merge: () => Effect.void,
            reserve: () => Effect.void,
          },
          { load: () => Effect.succeed([]), merge: () => Effect.void },
          { load: () => Effect.succeed({ status: "missing" as const }), merge: () => Effect.void },
          { load: () => Effect.succeed({}), save: () => Effect.void },
          () => Effect.succeed({}),
          () => Effect.void,
          () => Effect.succeed(false),
          {
            saveCensus: publishSourceCensus,
            engineBucket: r2Pass.bucket,
            engineSleep: () => Effect.void,
            callHttpWorkerEngineFetch: () => {
              httpEngineCalls.push("http");

              return Effect.succeed({ status: 500, text: "calton must not use HTTP worker" });
            },
            callContainerHealth: (slotName) =>
              Effect.sync(() => {
                events.push(`health:${slotName}`);

                return { status: 200, text: JSON.stringify({ ready: true }) };
              }),
            callContainerEngineFetch: (slotName, body) => {
              const req = Schema.decodeUnknownSync(EngineFetchPayloadJson)(body);
              events.push(`fetch:${slotName}:${req.transport}:${req.url}`);

              if (req.sessionId !== undefined) seenSessionIds.add(req.sessionId);

              proxyHeaders.push({
                referer: req.headers?.referer,
                secFetchSite: req.headers?.["sec-fetch-site"],
              });

              if (req.url === `${CALTON_ORIGIN}/parts/`) {
                const html = caltonDoc(
                  "/parts/",
                  `<div class="iisMakesMenu"><a href="${CALTON_ORIGIN}/parts/CHEVROLET" class="aps-make-link"><span class="aps-make-link__label">CHEVROLET</span><span class="aps-make-link__count">4250</span></a></div>`,
                );

                return Effect.succeed({
                  status: 200,
                  text: JSON.stringify({
                    ok: true,
                    status: 200,
                    finalUrl: req.url,
                    headers: { "content-type": "text/html; charset=utf-8" },
                    setCookies: [],
                    body: html,
                    bodyEncoding: "utf8",
                    bytes: Buffer.byteLength(html),
                  }),
                });
              }

              // Mid-crawl 403 triggers clean Defer on page 2 after 1 spacing interval.
              return Effect.succeed({
                status: 200,
                text: JSON.stringify({
                  ok: true,
                  status: 403,
                  finalUrl: req.url,
                  headers: { "content-type": "text/html" },
                  setCookies: [],
                  body: "Blocked",
                  bodyEncoding: "utf8",
                  bytes: 7,
                }),
              });
            },
          },
        );

        const [dayRow] = yield* listSourceDays(DAY);

        return { pass, dayRow, r2Keys: r2Pass.keys() };
      }).pipe(Effect.provide(Layer.mergeAll(dbPass, configLayer))),
    );

    const caltonPassOutcome = passCheck.pass.outcomes.find((o) => o.source === "calton");
    expect(caltonPassOutcome?.status).toBe("held");
    expect(isCheckpointResumeError(caltonPassOutcome?.error ?? null)).toBe(true);
    expect(isRateLimitCooldownError(caltonPassOutcome?.error ?? null)).toBe(true);
    expect(caltonPassOutcome?.error).toBe(
      "Pass cooldown saved; checkpoint resumes after 600000 ms.",
    );
    expect(passCheck.dayRow?.failedAttempts).toBe(0);
    expect(events[0]).toBe("health:pool-large-1");
    expect(events[1]).toBe(`fetch:pool-large-1:proxy:${CALTON_ORIGIN}/parts/`);
    expect(events[2]).toBe(`fetch:pool-large-1:proxy:${CALTON_ORIGIN}/parts/CHEVROLET`);
    expect(events.at(-1)).toBe("stop:pool-large-1");
    expect(seenSessionIds.size).toBe(1);
    expect(proxyHeaders.every((h) => h.referer === `${CALTON_ORIGIN}/`)).toBe(true);
    expect(proxyHeaders.every((h) => h.secFetchSite === "same-origin")).toBe(true);
    expect(legacyCalls).toEqual([]);
    expect(httpEngineCalls).toEqual([]);
    expect(legacyTerminalLoads).toBe(0);
    expect(legacyTerminalSaves).toBe(0);
    expect(
      passCheck.r2Keys.some(
        (k) => k.startsWith(`engine-parts/${DAY}/calton/`) && k.includes("cursor-"),
      ),
    ).toBe(true);

    // Feeding calton's persisted 403 refusal cooldown row into the scheduler must drop urg:aws
    // concurrency from 2 to 1 and block peers (central, aviation) for the 10-minute cooldown.
    const caltonDayRow = passCheck.dayRow;
    expect(caltonDayRow).toBeDefined();

    if (caltonDayRow !== undefined) {
      const checkAtMs = (caltonDayRow.lastCompletedAt ?? NOW_MS) + 30_000;
      expect(sharedOriginConcurrencyLimit("urg:aws", [caltonDayRow])).toBe(1);
      expect(
        dueSources({
          days: [caltonDayRow],
          enabledSources: ["calton", "central", "aviation"],
          pausedSources: new Set(),
          nowMs: checkAtMs,
        }),
      ).toEqual([]);
      expect(
        canClaimSharedOriginGroup({ source: "central", days: [caltonDayRow], nowMs: checkAtMs }),
      ).toBe(false);
      expect(
        canClaimSharedOriginGroup({ source: "aviation", days: [caltonDayRow], nowMs: checkAtMs }),
      ).toBe(false);
    }

    // Verify chunk-level deferral classification directly: calton 403 -> refusal (403, 600s),
    // while calton 503 -> transient (503, 60s).
    const directRegistered = getUnifiedEngineSource("calton");
    expect(directRegistered).not.toBeNull();

    if (directRegistered === null) throw new Error("Expected calton registered.");

    const runCaltonMidStatus = async (status: 403 | 503) => {
      const localR2 = createMemoryR2Bucket();

      const localProxy = createRemoteEngineFetchAdapter("proxy", (body) => {
        const req = Schema.decodeUnknownSync(EngineFetchPayloadJson)(body);

        if (req.url === `${CALTON_ORIGIN}/parts/`) {
          const html = caltonDoc(
            "/parts/",
            `<div class="iisMakesMenu"><a href="${CALTON_ORIGIN}/parts/CHEVROLET" class="aps-make-link"><span class="aps-make-link__label">CHEVROLET</span><span class="aps-make-link__count">4250</span></a></div>`,
          );

          return Effect.succeed({
            status: 200,
            text: JSON.stringify({
              ok: true,
              status: 200,
              finalUrl: req.url,
              headers: { "content-type": "text/html; charset=utf-8" },
              setCookies: [],
              body: html,
              bodyEncoding: "utf8",
              bytes: Buffer.byteLength(html),
            }),
          });
        }

        return Effect.succeed({
          status: 200,
          text: JSON.stringify({
            ok: true,
            status,
            finalUrl: req.url,
            headers: { "content-type": "text/html" },
            setCookies: [],
            body: status === 403 ? "Blocked" : "Unavailable",
            bodyEncoding: "utf8",
            bytes: status === 403 ? 7 : 11,
          }),
        });
      });

      return Effect.runPromise(
        createUnifiedEngineChunkRunner({
          registered: directRegistered,
          bucket: localR2.bucket,
          transports: createEngineTransportRegistry({ proxyAdapter: localProxy }),
          loadPriorRun: () =>
            Effect.succeed({
              priorCountsByYard: new Map([["elkridge", 4250]]),
              priorVehiclesByYard: new Map(),
            }),
          sleep: () => Effect.void,
        }).runChunk({
          source: "calton",
          day: DAY,
          runId: `run-calton-mid-${status}`,
        }),
      );
    };

    const refusal403Chunk = await runCaltonMidStatus(403);
    expect(refusal403Chunk.status).toBe("paused");
    expect(refusal403Chunk.retryAfterMs).toBe(600_000);
    expect(refusal403Chunk.deferral?.status).toBe(403);
    expect(refusal403Chunk.deferral?.kind).toBe("refusal");

    const transient503Chunk = await runCaltonMidStatus(503);
    expect(transient503Chunk.status).toBe("paused");
    expect(transient503Chunk.retryAfterMs).toBe(60_000);
    expect(transient503Chunk.deferral?.status).toBe(503);
    expect(transient503Chunk.deferral?.kind).toBe("transient");

    // Part 2: Full end-to-end CALTON_SOURCE publication with 4,250 cars (>= initialMinimumCount 4,183)
    // across 5 models (850 each), exercising multi-part R2 vehicle streaming and clean publishSourceCensus.
    const models = ["IMPALA", "MALIBU", "CRUZE", "COBALT", "EQUINOX"] as const;
    const perModel = 850;
    const totalCars = models.length * perModel;

    const modelHtmlByUrl = new Map<string, string>();
    let carIndex = 0;

    for (const model of models) {
      const cards: string[] = [];

      for (let i = 0; i < perModel; i += 1) {
        carIndex += 1;
        const vin = makeValidVin("1CALT", carIndex);
        const stock = `C${String(carIndex).padStart(5, "0")}`;
        cards.push(caltonCard(stock, vin, model));
      }

      modelHtmlByUrl.set(
        `${CALTON_ORIGIN}/parts/CHEVROLET/${model}`,
        caltonDoc(
          `/parts/CHEVROLET/${model}`,
          `<div id="iiscont"><div class="aps-la-grid">${cards.join("")}</div></div>`,
        ),
      );
    }

    const pagesByUrl = new Map<string, string>([
      [
        `${CALTON_ORIGIN}/`,
        caltonDoc(
          "/",
          `<div class="aps-latest-arrivals"><p class="aps-la-no-results">No vehicles found.</p></div>`,
        ),
      ],
      [
        `${CALTON_ORIGIN}/parts/`,
        caltonDoc(
          "/parts/",
          `<div class="iisMakesMenu"><a href="${CALTON_ORIGIN}/parts/CHEVROLET" class="aps-make-link"><span class="aps-make-link__label">CHEVROLET</span><span class="aps-make-link__count">${totalCars}</span></a></div>`,
        ),
      ],
      [
        `${CALTON_ORIGIN}/parts/CHEVROLET`,
        caltonDoc(
          "/parts/CHEVROLET",
          `<div id="menumodellist">${models
            .map(
              (m) =>
                `<a href="${CALTON_ORIGIN}/parts/CHEVROLET/${m}" class="aps-model-link"><span class="aps-make-link__label">${m}</span><span class="aps-make-link__count">${perModel}</span></a>`,
            )
            .join("")}</div>`,
        ),
      ],
      ...modelHtmlByUrl,
    ]);

    const dbFull = PgliteClient.layer({});
    const r2Full = createMemoryR2Bucket();
    const observedVehicleParts = new Set<string>();

    const trackedBucket: HandoffBucket = {
      ...r2Full.bucket,
      put: (key, value, options) => {
        if (key.includes("/vehicles-")) observedVehicleParts.add(key);

        return r2Full.bucket.put(key, value, options);
      },
    };

    const registered = getUnifiedEngineSource("calton");
    expect(registered).not.toBeNull();

    if (registered === null) throw new Error("Expected calton registered.");

    const proxyAdapter = createRemoteEngineFetchAdapter(
      "proxy",
      (body) => {
        const req = Schema.decodeUnknownSync(EngineFetchPayloadJson)(body);
        expect(req.transport).toBe("proxy");
        expect(req.sessionId).toBe("calton-e2e");

        const html = pagesByUrl.get(req.url) ?? "";

        return Effect.succeed({
          status: 200,
          text: JSON.stringify({
            ok: true,
            status: 200,
            finalUrl: req.url,
            headers: { "content-type": "text/html; charset=utf-8" },
            setCookies: [],
            body: html,
            bodyEncoding: "utf8",
            bytes: Buffer.byteLength(html),
          }),
        });
      },
      { sessionId: "calton-e2e" },
    );

    const fullResult = await Effect.runPromise(
      Effect.gen(function* () {
        yield* setupSchema;
        yield* seedYardWithVehicles({
          yard: caltonYard,
          vehicles: [makeTestVehicle("calton", caltonYard, makeValidVin("1CALT", 1), 1)],
        });
        yield* seedSourceCensusBaseline({
          source: "calton",
          runId: "seed-calton-full",
          publishedAt: PRIOR_PUBLISHED_AT,
          accepted: 1,
          sha256: "e".repeat(64),
          yards: [{ code: "elkridge", accepted: 1 }],
        });

        const sql = yield* SqlClient.SqlClient;
        const dbLayer = Layer.succeed(SqlClient.SqlClient, sql);

        const outcome: SourceRunOutcome = yield* runSourceDailyIngestion({
          source: "calton",
          day: DAY,
          runId: "run-calton-full",
          runner: createUnifiedEngineChunkRunner({
            registered,
            bucket: trackedBucket,
            transports: createEngineTransportRegistry({ proxyAdapter }),
            loadPriorRun: () => loadEnginePriorRunSnapshot("calton").pipe(Effect.provide(dbLayer)),
            sleep: () => Effect.void,
          }),
          progressStore: createSourceProgressStore(trackedBucket, "calton"),
        });

        const [liveCount] = yield* sql<{ readonly n: number }>`
          SELECT count(*)::int AS n FROM inventory.vehicle
          WHERE source = 'calton' AND location_code = 'elkridge' AND missing_since_at IS NULL`;

        return { outcome, liveCount: liveCount?.n ?? 0, r2Keys: r2Full.keys() };
      }).pipe(Effect.provide(dbFull)),
    );

    expect(fullResult.outcome.status).toBe("published");
    expect(fullResult.outcome.accepted).toBe(totalCars);
    expect(fullResult.liveCount).toBe(totalCars);
    // 4,250 cars chunked at 1,000 vehicles/part produces >= 5 gzipped R2 vehicle parts.
    expect(observedVehicleParts.size).toBeGreaterThanOrEqual(5);
    // All engine-parts/ keys cleaned up after publish.
    expect(fullResult.r2Keys.filter((k) => k.startsWith(`engine-parts/${DAY}/calton/`))).toEqual(
      [],
    );
  }, 30_000);

  test("calton stalled 403 deferrals past the 5th pass and all-pages-403 transport-blocked failures both retain HTTP 403 and classify as external_refusal (4h -> 8h -> 12h)", async () => {
    const CALTON_ORIGIN = "https://caltonautoparts.com";
    const registered = getUnifiedEngineSource("calton");
    expect(registered).not.toBeNull();

    if (registered === null) throw new Error("Expected calton registered.");

    const caltonDoc = (canonicalPath: string, bodyHtml: string) =>
      `<!doctype html><html><head><link rel="canonical" href="${CALTON_ORIGIN}${canonicalPath}" /><script>var urgid='MM28';</script></head><body><div>Calton Auto Parts Recyclers 7491 Washington Blvd Elkridge MD 21075</div>${bodyHtml}</body></html>`;

    // Route 1: Calton opening page succeeds, then mid-crawl /parts/CHEVROLET returns 403 across
    // 5 consecutive zero-progress deferral passes -> 5th stalled pass clears checkpoint, retains
    // HTTP 403 in last_error, and classifies as external_refusal (4h -> 8h -> 12h backoff).
    const r2Stall = createMemoryR2Bucket();

    const midCrawl403Adapter = createRemoteEngineFetchAdapter("proxy", (body) => {
      const req = Schema.decodeUnknownSync(EngineFetchPayloadJson)(body);

      if (req.url === `${CALTON_ORIGIN}/parts/`) {
        const html = caltonDoc(
          "/parts/",
          `<div class="iisMakesMenu"><a href="${CALTON_ORIGIN}/parts/CHEVROLET" class="aps-make-link"><span class="aps-make-link__label">CHEVROLET</span><span class="aps-make-link__count">4250</span></a></div>`,
        );

        return Effect.succeed({
          status: 200,
          text: JSON.stringify({
            ok: true,
            status: 200,
            finalUrl: req.url,
            headers: { "content-type": "text/html; charset=utf-8" },
            setCookies: [],
            body: html,
            bodyEncoding: "utf8",
            bytes: Buffer.byteLength(html),
          }),
        });
      }

      return Effect.succeed({
        status: 200,
        text: JSON.stringify({
          ok: true,
          status: 403,
          finalUrl: req.url,
          headers: { "content-type": "text/html" },
          setCookies: [],
          body: "Forbidden",
          bodyEncoding: "utf8",
          bytes: 9,
        }),
      });
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* setupSchema;
        const sql = yield* SqlClient.SqlClient;

        yield* seedSourceCensusBaseline({
          source: "calton",
          runId: "seed-calton-stalled-403",
          publishedAt: PRIOR_PUBLISHED_AT,
          accepted: 4250,
          sha256: "a".repeat(64),
          yards: [{ code: "elkridge", accepted: 4250 }],
        });

        const runner = createUnifiedEngineChunkRunner({
          registered,
          bucket: r2Stall.bucket,
          transports: createEngineTransportRegistry({ proxyAdapter: midCrawl403Adapter }),
          loadPriorRun: () =>
            Effect.succeed({
              priorCountsByYard: new Map([["elkridge", 4250]]),
              priorVehiclesByYard: new Map(),
            }),
          sleep: () => Effect.void,
        });

        const progressStore = createSourceProgressStore(r2Stall.bucket, "calton");

        // Pass 1 advances /parts/ then defers on /parts/CHEVROLET 403 (consecutiveCooldowns=0);
        // Passes 2..5 stall with 0 pages processed (consecutiveCooldowns=1..4);
        // Pass 6 hits consecutiveCooldowns=5 > 4 and clears checkpoint while preserving HTTP 403.
        for (let pass = 1; pass <= 6; pass += 1) {
          const outcome = yield* runSourceDailyIngestion({
            source: "calton",
            day: DAY,
            runId: `calton-stalled-403-${pass}`,
            runner,
            progressStore,
          });

          expect(outcome.status).toBe("held");
          const [row] = yield* listSourceDays(DAY);
          expect(row).toBeDefined();

          if (!row) throw new Error("Expected calton day row");

          if (pass <= 5) {
            expect(row.failedAttempts).toBe(0);
            expect(isRateLimitCooldownError(row.lastError)).toBe(true);
            const delayMs = retryDelayMsForDay(row);

            yield* sql`UPDATE inventory.ingestion_source_day
              SET last_started_at = last_started_at - ${delayMs + 1_000},
                  last_completed_at = last_completed_at - ${delayMs + 1_000}
              WHERE source = 'calton' AND day = ${DAY}::date`;
          } else {
            expect(row.failedAttempts).toBe(1);
            expect(row.lastError).toContain("stayed in cooldown for 5 consecutive passes");
            expect(row.lastError).toContain("HTTP 403");
            expect(classifyIngestionFailure(row.lastError)).toEqual({ kind: "external_refusal" });
            expect(retryDelayMsForDay(row)).toBe(refusalRetryDelayMs(1));
            expect(retryDelayMsForDay({ ...row, failedAttempts: 2 })).toBe(refusalRetryDelayMs(2));
            expect(retryDelayMsForDay({ ...row, failedAttempts: 3 })).toBe(refusalRetryDelayMs(3));
          }
        }
      }).pipe(Effect.provide(PgliteClient.layer({}))),
    );

    // Route 2: Every Calton page (including opening /parts/) returns HTTP 403 across all
    // maxRetryLaterAttempts -> engine fails with `Zero accepted yards (elkridge:transport-blocked (HTTP 403)).`,
    // which classifies as external_refusal (4h -> 8h -> 12h backoff).
    const always403Adapter = createRemoteEngineFetchAdapter("proxy", (body) => {
      const req = Schema.decodeUnknownSync(EngineFetchPayloadJson)(body);

      return Effect.succeed({
        status: 200,
        text: JSON.stringify({
          ok: true,
          status: 403,
          finalUrl: req.url,
          headers: { "content-type": "text/html" },
          setCookies: [],
          body: "Forbidden",
          bodyEncoding: "utf8",
          bytes: 9,
        }),
      });
    });

    const r2Blocked = createMemoryR2Bucket();

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* setupSchema;
        const sql = yield* SqlClient.SqlClient;

        yield* seedSourceCensusBaseline({
          source: "calton",
          runId: "seed-calton-blocked-403",
          publishedAt: PRIOR_PUBLISHED_AT,
          accepted: 4250,
          sha256: "b".repeat(64),
          yards: [{ code: "elkridge", accepted: 4250 }],
        });

        const runner = createUnifiedEngineChunkRunner({
          registered,
          bucket: r2Blocked.bucket,
          transports: createEngineTransportRegistry({ proxyAdapter: always403Adapter }),
          loadPriorRun: () =>
            Effect.succeed({
              priorCountsByYard: new Map([["elkridge", 4250]]),
              priorVehiclesByYard: new Map(),
            }),
          sleep: () => Effect.void,
        });

        const progressStore = createSourceProgressStore(r2Blocked.bucket, "calton");

        for (let pass = 1; pass <= 4; pass += 1) {
          const outcome = yield* runSourceDailyIngestion({
            source: "calton",
            day: DAY,
            runId: `calton-all-403-transport-blocked-${pass}`,
            runner,
            progressStore,
          });

          expect(outcome.status).toBe("held");
          const [row] = yield* listSourceDays(DAY);
          expect(row).toBeDefined();

          if (!row) throw new Error("Expected calton day row");

          if (pass < 4) {
            expect(row.failedAttempts).toBe(0);
            const delayMs = retryDelayMsForDay(row);

            yield* sql`UPDATE inventory.ingestion_source_day
              SET last_started_at = last_started_at - ${delayMs + 1_000},
                  last_completed_at = last_completed_at - ${delayMs + 1_000}
              WHERE source = 'calton' AND day = ${DAY}::date`;
          } else {
            expect(row.failedAttempts).toBe(1);
            expect(row.lastError).toContain("elkridge:transport-blocked (HTTP 403)");
            expect(classifyIngestionFailure(row.lastError)).toEqual({ kind: "external_refusal" });
            expect(retryDelayMsForDay(row)).toBe(refusalRetryDelayMs(1));
            expect(retryDelayMsForDay({ ...row, failedAttempts: 2 })).toBe(refusalRetryDelayMs(2));
            expect(retryDelayMsForDay({ ...row, failedAttempts: 3 })).toBe(refusalRetryDelayMs(3));
          }
        }
      }).pipe(Effect.provide(PgliteClient.layer({}))),
    );
  }, 30_000);

  test("paulthin seeds via migration 81, runs pure-HTTP /engine/fetch + vPIC through runDuePass into PGlite, leaves no R2 parts, and is a no-op on a second pass", async () => {
    const PAULTHIN_SEARCH_URL = "https://paulthin.hollanderstores.com/VehicleDealerSearch";
    const VPIC_URL = "https://vpic.nhtsa.dot.gov/api/vehicles/DecodeVINValuesBatch/";
    const nativeVin = "5TDZA22C26S539670";
    const blankMakeVin = "1C6RR7FG6DS613588";

    const syntheticCheckDigitVin = (prefix8: string, suffix8: string): string => {
      for (const check of "0123456789X") {
        const candidate = `${prefix8}${check}${suffix8}`;

        if (inventoryVinWithCheckDigit(candidate, "") === candidate) return candidate;
      }

      throw new Error(`No valid ISO 3779 check digit for ${prefix8}_${suffix8}.`);
    };

    // 620 valid VINs clear both the 332 floor and the 60% first-publish guard against the 998 baseline.
    const cards: string[] = [
      `<div class="individualPartHolder"><div class="partImageHolder"><div><span> &#39;06 TOYOTA SIENNA </span></div><div class="imageHolder"><img src="https://d1vnbry5hm94g5.cloudfront.net/7B/N6/C2/Q2/P-T.jpg" /></div><ul><li>VIN ${nativeVin}</li></ul><ul><li>Stock# R5210</li></ul><div class="linkHolder"><a href="/VehicleDealerShowParts/8568/73139385">View Parts</a></div></div></div>`,
      `<div class="individualPartHolder"><div class="partImageHolder"><div><span> &#39;13  RAM1500 </span></div><div class="imageHolder"><img src="/Images/ImageNotAvailable_lessOld.png" /></div><ul><li>VIN ${blankMakeVin}</li></ul><ul><li>Stock# R5200</li></ul><div class="linkHolder"><a href="/VehicleDealerShowParts/8568/73135059">View Parts</a></div></div></div>`,
    ];

    for (let i = cards.length; i < 620; i += 1) {
      const vin = syntheticCheckDigitVin("5TDZA22C", `6S${String(540000 + i)}`);
      cards.push(
        `<div class="individualPartHolder"><div class="partImageHolder"><div><span> &#39;06 TOYOTA SIENNA </span></div><div class="imageHolder"><img src="https://d1vnbry5hm94g5.cloudfront.net/7B/N6/C2/Q2/P-T.jpg" /></div><ul><li>VIN ${vin}</li></ul><ul><li>Stock# R${String(6000 + i)}</li></ul><div class="linkHolder"><a href="/VehicleDealerShowParts/8568/${73000000 + i}">View Parts</a></div></div></div>`,
      );
    }

    const cardHtml = `<!doctype html><html><body><a href="/" class="hpdcLogo">Paul&#39;s Auto Yard TH</a><p>Showing ${cards.length} Vehicles in Inventory</p>${cards.join("\n")}</body></html>`;

    const vpicJson = JSON.stringify({
      Count: 1,
      Results: [{ VIN: blankMakeVin, Make: "RAM", ErrorCode: "0" }],
    });

    const httpFetchUrls: string[] = [];
    const containerCalls: string[] = [];
    const legacyCalls: string[] = [];
    const r2 = createMemoryR2Bucket();
    const db = PgliteClient.layer({});

    const configLayer = ConfigProvider.layer(
      ConfigProvider.fromUnknown({
        INGESTION_CONTAINER_SECRET: "test-secret",
        INGESTION_ENABLED_SOURCES: "paulthin",
      }),
    );

    const runPass = (dbLayer: Layer.Layer<SqlClient.SqlClient>, day: typeof IngestionDay.Type) =>
      runDuePass(
        { day, requestedSources: ["paulthin"], republish: false },
        dbLayer,
        () => {
          legacyCalls.push("http");

          return Effect.succeed({ status: 500, text: "paulthin must not use legacy http" });
        },
        () => {
          legacyCalls.push("container");

          return Effect.succeed({ status: 500, text: "paulthin must not use legacy container" });
        },
        () => Effect.void,
        () => Effect.void,
        () => Effect.void,
        () => Effect.succeed(true),
        () => Effect.succeed({ status: "missing" as const }),
        (source) => createSourceProgressStore(r2.bucket, source),
        { load: () => Effect.succeed({ status: "missing" as const }), save: () => Effect.void },
        {
          load: () => Effect.succeed({ status: "missing" as const }),
          merge: () => Effect.void,
          reserve: () => Effect.void,
        },
        { load: () => Effect.succeed([]), merge: () => Effect.void },
        { load: () => Effect.succeed({ status: "missing" as const }), merge: () => Effect.void },
        { load: () => Effect.succeed({}), save: () => Effect.void },
        () => Effect.succeed({}),
        () => Effect.void,
        () => Effect.succeed(false),
        {
          saveCensus: publishSourceCensus,
          engineBucket: r2.bucket,
          engineSleep: () => Effect.void,
          callContainerHealth: (slotName) => {
            containerCalls.push(`health:${slotName}`);

            return Effect.succeed({ status: 500, text: "paulthin must not warm container" });
          },
          callContainerEngineFetch: (slotName) => {
            containerCalls.push(`fetch:${slotName}`);

            return Effect.succeed({ status: 500, text: "paulthin must not use container" });
          },
          callHttpWorkerEngineFetch: (body) => {
            const req = Schema.decodeUnknownSync(EngineFetchPayloadJson)(body);
            httpFetchUrls.push(req.url);
            const isVpic = req.url === VPIC_URL;
            const respBody = isVpic ? vpicJson : cardHtml;

            const contentType = isVpic
              ? "application/json; charset=utf-8"
              : "text/html; charset=utf-8";

            return Effect.succeed({
              status: 200,
              text: JSON.stringify({
                ok: true,
                status: 200,
                finalUrl: req.url,
                headers: { "content-type": contentType },
                setCookies: [],
                body: respBody,
                bodyEncoding: "utf8",
                bytes: Buffer.byteLength(respBody),
              }),
            });
          },
        },
      );

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        yield* setupSchema;
        yield* seedPaulthinCensusBaseline;
        const sql = yield* SqlClient.SqlClient;
        const dbLayer = Layer.succeed(SqlClient.SqlClient, sql);

        const firstPass = yield* runPass(dbLayer, DAY);
        const secondPass = yield* runPass(dbLayer, DAY);

        const [countRow] = yield* sql<{ readonly total: number }>`
          SELECT count(*)::int AS total FROM inventory.vehicle
          WHERE source = 'paulthin' AND missing_since_at IS NULL`;

        const [decodedRow] = yield* sql<{
          readonly make: string;
          readonly model: string;
          readonly location_code: string;
        }>`
          SELECT make, model, location_code FROM inventory.vehicle
          WHERE source = 'paulthin' AND vin = ${blankMakeVin}`;

        return {
          firstPass,
          secondPass,
          total: countRow?.total ?? 0,
          decodedRow,
          r2Keys: r2.keys(),
        };
      }).pipe(Effect.provide(Layer.mergeAll(db, configLayer))),
    );

    const firstOutcome = result.firstPass.outcomes.find((o) => o.source === "paulthin");
    expect(firstOutcome?.status).toBe("published");
    expect(firstOutcome?.accepted).toBe(620);
    expect(result.secondPass.dueCount).toBe(0);
    expect(result.secondPass.outcomes).toEqual([]);
    expect(result.total).toBe(620);
    expect(result.decodedRow).toEqual({
      make: "Ram",
      model: "RAM1500",
      location_code: "terrehaute",
    });
    expect(result.r2Keys.filter((k) => k.startsWith(`engine-parts/${DAY}/paulthin/`))).toEqual([]);
    expect(legacyCalls).toEqual([]);
    expect(containerCalls).toEqual([]);
    expect(httpFetchUrls).toEqual([PAULTHIN_SEARCH_URL, VPIC_URL]);
  }, 30_000);

  test("remote engine fetch adapter preserves lossless rawBytes for application/pdf and forwards allowedStatuses for Sucuri 307 challenges", async () => {
    const rawPdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x80, 0xfe, 0xff, 0x0a]);
    const wirePayloads: Array<typeof EngineFetchPayloadJson.Type> = [];

    const httpAdapter = createRemoteEngineFetchAdapter("http", (body) => {
      const parsed = Schema.decodeUnknownSync(EngineFetchPayloadJson)(body);
      wirePayloads.push(parsed);

      if (parsed.url.endsWith("/inventory.pdf")) {
        return Effect.succeed({
          status: 200,
          text: JSON.stringify({
            ok: true,
            status: 200,
            finalUrl: parsed.url,
            headers: { "content-type": "application/pdf" },
            setCookies: [],
            body: Buffer.from(rawPdfBytes).toString("base64"),
            bodyEncoding: "base64",
            bytes: rawPdfBytes.byteLength,
          }),
        });
      }

      return Effect.succeed({
        status: 200,
        text: JSON.stringify({
          ok: true,
          status: 307,
          finalUrl: parsed.url,
          headers: { "content-type": "text/html" },
          setCookies: [],
          body: "<html><script>S='sucuri';</script></html>",
          bodyEncoding: "utf8",
          bytes: 41,
        }),
      });
    });

    const limits = await Effect.runPromise(EngineLimits.resolve());
    const transports = createEngineTransportRegistry({ httpAdapter });

    const pdfBody = await Effect.runPromise(
      EngineTransport.executePage({
        site: { baseUrl: "http://picapartyard.com", platform: "millerstown", transport: "http" },
        page: {
          key: "millerstown:pdf",
          kind: "listing",
          url: "http://picapartyard.com/inventory.pdf",
          expectedMime: "application/pdf",
          followRedirects: false,
          yardCode: "tarentum",
        },
        limits,
        transports,
        session: createChunkTransportSession(Date.now()),
        now: () => Date.now(),
        sleep: () => Effect.void,
      }),
    );

    expect(wirePayloads[0]?.binaryBody).toBe(true);
    expect(pdfBody.rawBytes).toEqual(rawPdfBytes);
    expect(PageBody.readBytes(pdfBody)).toEqual(rawPdfBytes);

    const challengeBody = await Effect.runPromise(
      EngineTransport.executePage({
        site: { baseUrl: "https://wegotused.com", platform: "html-table", transport: "http" },
        page: {
          key: "harrys:listing:0",
          kind: "listing",
          url: "https://wegotused.com/inventory",
          expectedMime: "text/html",
          followRedirects: false,
          allowedStatuses: [307, 403],
          yardCode: "allentown",
        },
        limits,
        transports,
        session: createChunkTransportSession(Date.now()),
        now: () => Date.now(),
        sleep: () => Effect.void,
      }),
    );

    expect(wirePayloads[1]?.allowedStatuses).toEqual([307, 403]);
    expect(challengeBody.status).toBe(307);
    expect(challengeBody.body).toContain("sucuri");
    expect(ENGINE_LIMITS.maxBodyBytes).toBeGreaterThan(0);
  });

  test("runDuePass routes newly cutover HTTP source (aero) via HTTP Worker /engine/fetch and proxy source (littleton) via Container /engine/fetch with warmup", async () => {
    const db = PgliteClient.layer({});
    const r2 = createMemoryR2Bucket();
    const legacyCalls: string[] = [];
    const httpEngineUrls: string[] = [];
    const proxyEngineUrls: string[] = [];
    const warmedSlots: string[] = [];

    const configLayer = ConfigProvider.layer(
      ConfigProvider.fromUnknown({
        INGESTION_CONTAINER_SECRET: "test-secret",
        INGESTION_ENABLED_SOURCES: "aero,littleton",
      }),
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* setupSchema;

        yield* seedSourceCensusBaseline({
          source: "aero",
          runId: "seed-aero-cutover",
          publishedAt: PRIOR_PUBLISHED_AT,
          accepted: 116,
          sha256: "a".repeat(64),
          yards: [{ code: "shreveport", accepted: 116 }],
        });

        yield* seedSourceCensusBaseline({
          source: "littleton",
          runId: "seed-littleton-cutover",
          publishedAt: PRIOR_PUBLISHED_AT,
          accepted: 1081,
          sha256: "b".repeat(64),
          yards: [{ code: "littleton", accepted: 1081 }],
        });

        const sql = yield* SqlClient.SqlClient;
        const dbLayer = Layer.succeed(SqlClient.SqlClient, sql);

        yield* runDuePass(
          { day: DAY, requestedSources: ["aero", "littleton"], republish: false },
          dbLayer,
          (body) => {
            legacyCalls.push(`http:${body.slice(0, 60)}`);

            return Effect.succeed({ status: 500, text: "unexpected legacy http call" });
          },
          (_slotName, body) => {
            legacyCalls.push(`container:${body.slice(0, 60)}`);

            return Effect.succeed({ status: 500, text: "unexpected legacy container call" });
          },
          () => Effect.void,
          () => Effect.void,
          () => Effect.void,
          () => Effect.succeed(true),
          () => Effect.succeed({ status: "missing" as const }),
          (source) => createSourceProgressStore(r2.bucket, source),
          { load: () => Effect.succeed({ status: "missing" as const }), save: () => Effect.void },
          {
            load: () => Effect.succeed({ status: "missing" as const }),
            merge: () => Effect.void,
            reserve: () => Effect.void,
          },
          { load: () => Effect.succeed([]), merge: () => Effect.void },
          { load: () => Effect.succeed({ status: "missing" as const }), merge: () => Effect.void },
          { load: () => Effect.succeed({}), save: () => Effect.void },
          () => Effect.succeed({}),
          () => Effect.void,
          () => Effect.succeed(false),
          {
            saveCensus: publishSourceCensus,
            engineBucket: r2.bucket,
            engineSleep: () => Effect.void,
            callHttpWorkerEngineFetch: (body) => {
              const req = Schema.decodeUnknownSync(EngineFetchPayloadJson)(body);
              httpEngineUrls.push(req.url);

              return Effect.succeed({
                status: 200,
                text: JSON.stringify({
                  ok: true,
                  status: 503,
                  finalUrl: req.url,
                  headers: { "content-type": "text/plain" },
                  setCookies: [],
                  body: "Service Unavailable",
                  bytes: 19,
                }),
              });
            },
            callContainerHealth: (slotName) => {
              warmedSlots.push(slotName);

              return Effect.succeed({ status: 200, text: '{"ok":true}' });
            },
            callContainerEngineFetch: (_slotName, body) => {
              const req = Schema.decodeUnknownSync(EngineFetchPayloadJson)(body);
              proxyEngineUrls.push(req.url);

              return Effect.succeed({
                status: 200,
                text: JSON.stringify({
                  ok: true,
                  status: 503,
                  finalUrl: req.url,
                  headers: { "content-type": "text/plain" },
                  setCookies: [],
                  body: "Service Unavailable",
                  bytes: 19,
                }),
              });
            },
          },
        );
      }).pipe(Effect.provide(Layer.mergeAll(db, configLayer))),
    );

    expect(legacyCalls).toEqual([]);
    expect(httpEngineUrls.length).toBeGreaterThanOrEqual(1);
    expect(httpEngineUrls.every((u) => u.includes("aero"))).toBe(true);
    expect(warmedSlots.length).toBe(1);
    expect(proxyEngineUrls.length).toBeGreaterThanOrEqual(1);
    expect(
      proxyEngineUrls.some((u) => u.includes("littleton") || u.includes("inventory-search-api")),
    ).toBe(true);
  });
});

function makeMockDonorPhotoBucket() {
  const objects = new Map<string, { readonly bytes: Uint8Array; readonly contentType?: string }>();
  let putCount = 0;

  const writer: DonorPhotoWriter = {
    put: (key, value, options) =>
      Effect.sync(() => {
        putCount += 1;
        objects.set(key, {
          bytes: new Uint8Array(value),
          ...(options?.httpMetadata?.contentType !== undefined
            ? { contentType: options.httpMetadata.contentType }
            : undefined),
        });
      }),
    get: (key) =>
      Effect.sync(() => {
        const entry = objects.get(key);

        if (entry === undefined) return null;

        const copy = new Uint8Array(entry.bytes);

        return {
          size: copy.byteLength,
          ...(entry.contentType !== undefined
            ? { httpMetadata: { contentType: entry.contentType } }
            : undefined),
          bytes: () => Effect.succeed(copy),
          text: () => Effect.succeed(new TextDecoder().decode(copy)),
        };
      }),
  };

  const reader: DonorPhotoReader = {
    get: (key) => writer.get?.(key) ?? Effect.succeed(null),
  };

  return {
    objects,
    writer,
    reader,
    keys: () => [...objects.keys()].sort(),
    putCount: () => putCount,
  };
}

function makeSampleJpeg(tagByte: number): Uint8Array {
  const payload = new Uint8Array(128);
  payload.set([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
  payload[16] = tagByte;
  payload[126] = 0xff;
  payload[127] = 0xd9;

  return payload;
}

function makeSamplePng(tagByte: number): Uint8Array {
  const payload = new Uint8Array(128);
  payload.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  payload[16] = tagByte;

  return payload;
}

describe("EnginePhotoMirror R2 host wiring", () => {
  test("resolveHostEnginePhotoMirror and validateHostEnginePhotoMirrorConfig enforce bare https origins without throwing during validation", () => {
    expect(resolveHostEnginePhotoMirror({})).toBeUndefined();
    expect(validateHostEnginePhotoMirrorConfig({})).toEqual({ status: "unconfigured" });
    expect(
      resolveHostEnginePhotoMirror({
        mirrorUrl: "https://junkyardindex.com",
        mirrorToken: "   ",
      }),
    ).toBeUndefined();
    expect(
      resolveHostEnginePhotoMirror({
        mirrorUrl: "   ",
        mirrorToken: "secret-token",
      }),
    ).toBeUndefined();

    expect(
      validateHostEnginePhotoMirrorConfig({
        mirrorUrl: "https://junkyardindex.com/",
        mirrorToken: "secret-token",
        appOrigin: "https://junkyardindex.com/",
      }),
    ).toEqual({
      status: "configured",
      config: {
        mirrorUrl: "https://junkyardindex.com",
        mirrorToken: "secret-token",
        appOrigin: "https://junkyardindex.com",
      },
    });

    for (const badMirrorUrl of [
      "ftp://invalid.example",
      "http://localhost:3000",
      "http://junkyardindex.com",
      "https://junkyardindex.com/subpath",
      "https://junkyardindex.com/?q=1",
      "https://junkyardindex.com/#frag",
      "https://user:pass@junkyardindex.com",
    ]) {
      expect(() =>
        createHostEnginePhotoMirror({
          mirrorUrl: badMirrorUrl,
          mirrorToken: "secret-token",
        }),
      ).toThrow("Invalid DONOR_PHOTO_MIRROR_URL");

      const validation = validateHostEnginePhotoMirrorConfig({
        mirrorUrl: badMirrorUrl,
        mirrorToken: "secret-token",
      });

      expect(validation.status).toBe("invalid");

      if (validation.status === "invalid") {
        expect(validation.message).toContain("DONOR_PHOTO_MIRROR_URL");
        expect(validation.message).not.toContain(badMirrorUrl);
        expect(validation.message).not.toContain("user:pass");
      }
    }

    for (const badAppOrigin of [
      "http://localhost:3000",
      "http://insecure.example",
      "https://junkyardindex.com/subpath",
      "https://junkyardindex.com/?q=1",
    ]) {
      expect(() =>
        createHostEnginePhotoMirror({
          mirrorUrl: "https://junkyardindex.com",
          mirrorToken: "secret-token",
          appOrigin: badAppOrigin,
        }),
      ).toThrow("Invalid photo appOrigin");

      const validation = validateHostEnginePhotoMirrorConfig({
        mirrorUrl: "https://junkyardindex.com",
        mirrorToken: "secret-token",
        appOrigin: badAppOrigin,
      });

      expect(validation.status).toBe("invalid");

      if (validation.status === "invalid") {
        expect(validation.message).toContain("NEXT_PUBLIC_APP_URL");
        expect(validation.message).not.toContain(badAppOrigin);
      }
    }

    const appOriginCredsValidation = validateHostEnginePhotoMirrorConfig({
      mirrorUrl: "https://junkyardindex.com",
      mirrorToken: "secret-token",
      appOrigin: "https://user:pass@junkyardindex.com",
    });

    expect(appOriginCredsValidation.status).toBe("invalid");

    if (appOriginCredsValidation.status === "invalid") {
      expect(appOriginCredsValidation.message).toContain("NEXT_PUBLIC_APP_URL");
      expect(appOriginCredsValidation.message).not.toContain("user:pass");
    }

    expect(() =>
      createHostEnginePhotoMirror({
        mirrorUrl: "https://junkyardindex.com",
        mirrorToken: "   ",
      }),
    ).toThrow("DONOR_PHOTO_MIRROR_TOKEN");
  });

  test("runDuePass continues and publishes normally when NEXT_PUBLIC_APP_URL or DONOR_PHOTO_MIRROR_URL is malformed", async () => {
    const syntheticCheckDigitVin = (prefix8: string, suffix8: string): string => {
      for (const check of "0123456789X") {
        const candidate = `${prefix8}${check}${suffix8}`;

        if (inventoryVinWithCheckDigit(candidate, "") === candidate) return candidate;
      }

      throw new Error(`No valid ISO 3779 check digit for ${prefix8}_${suffix8}.`);
    };

    const cards: string[] = [];

    for (let i = 0; i < 620; i += 1) {
      const vin = syntheticCheckDigitVin("5TDZA22C", `6S${String(580000 + i)}`);
      cards.push(
        `<div class="individualPartHolder"><div class="partImageHolder"><div><span> &#39;06 TOYOTA SIENNA </span></div><div class="imageHolder"><img src="https://d1vnbry5hm94g5.cloudfront.net/7B/N6/C2/Q2/P-T.jpg" /></div><ul><li>VIN ${vin}</li></ul><ul><li>Stock# M${String(6000 + i)}</li></ul><div class="linkHolder"><a href="/VehicleDealerShowParts/8568/${73000000 + i}">View Parts</a></div></div></div>`,
      );
    }

    const cardHtml = `<!doctype html><html><body><a href="/" class="hpdcLogo">Paul&#39;s Auto Yard TH</a><p>Showing ${cards.length} Vehicles in Inventory</p>${cards.join("\n")}</body></html>`;

    for (const badEnv of [
      {
        INGESTION_CONTAINER_SECRET: "test-secret",
        INGESTION_ENABLED_SOURCES: "paulthin",
        NEXT_PUBLIC_APP_URL: "http://localhost:3000",
        DONOR_PHOTO_MIRROR_URL: "https://junkyardindex.com",
        DONOR_PHOTO_MIRROR_TOKEN: "test-mirror-token",
      },
      {
        INGESTION_CONTAINER_SECRET: "test-secret",
        INGESTION_ENABLED_SOURCES: "paulthin",
        NEXT_PUBLIC_APP_URL: "https://junkyardindex.com",
        DONOR_PHOTO_MIRROR_URL: "https://junkyardindex.com/bad-path",
        DONOR_PHOTO_MIRROR_TOKEN: "test-mirror-token",
      },
    ]) {
      const db = PgliteClient.layer({});
      const r2 = createMemoryR2Bucket();
      const configLayer = ConfigProvider.layer(ConfigProvider.fromUnknown(badEnv));

      const result = await Effect.runPromise(
        Effect.gen(function* () {
          yield* setupSchema;
          yield* seedPaulthinCensusBaseline;

          const sql = yield* SqlClient.SqlClient;
          const dbLayer = Layer.succeed(SqlClient.SqlClient, sql);

          const pass = yield* runDuePass(
            { day: DAY, requestedSources: ["paulthin"], republish: false },
            dbLayer,
            () => Effect.succeed({ status: 500, text: "unexpected legacy http" }),
            () => Effect.succeed({ status: 500, text: "unexpected legacy container" }),
            () => Effect.void,
            () => Effect.void,
            () => Effect.void,
            () => Effect.succeed(true),
            () => Effect.succeed({ status: "missing" as const }),
            (source) => createSourceProgressStore(r2.bucket, source),
            { load: () => Effect.succeed({ status: "missing" as const }), save: () => Effect.void },
            {
              load: () => Effect.succeed({ status: "missing" as const }),
              merge: () => Effect.void,
              reserve: () => Effect.void,
            },
            { load: () => Effect.succeed([]), merge: () => Effect.void },
            {
              load: () => Effect.succeed({ status: "missing" as const }),
              merge: () => Effect.void,
            },
            { load: () => Effect.succeed({}), save: () => Effect.void },
            () => Effect.succeed({}),
            () => Effect.void,
            () => Effect.succeed(false),
            {
              saveCensus: publishSourceCensus,
              engineBucket: r2.bucket,
              engineSleep: () => Effect.void,
              callHttpWorkerEngineFetch: (body) => {
                const req = Schema.decodeUnknownSync(EngineFetchPayloadJson)(body);

                return Effect.succeed({
                  status: 200,
                  text: JSON.stringify({
                    ok: true,
                    status: 200,
                    finalUrl: req.url,
                    headers: { "content-type": "text/html; charset=utf-8" },
                    setCookies: [],
                    body: cardHtml,
                    bodyEncoding: "utf8",
                    bytes: Buffer.byteLength(cardHtml),
                  }),
                });
              },
            },
          );

          const [countRow] = yield* sql<{ readonly total: number }>`
            SELECT count(*)::int AS total FROM inventory.vehicle
            WHERE source = 'paulthin' AND missing_since_at IS NULL`;

          return { pass, total: countRow?.total ?? 0 };
        }).pipe(Effect.provide(Layer.mergeAll(db, configLayer))),
      );

      expect(result.pass.status).toBe("ok");
      expect(result.pass.outcomes.find((o) => o.source === "paulthin")?.status).toBe("published");
      expect(result.total).toBe(620);
    }
  }, 30_000);

  test("routes photo downloads through bound HTTP runner and proxy container transports with binaryBody:true while keeping R2 PUT uploads direct", async () => {
    const MIRROR_ORIGIN = "https://junkyardindex.com";
    const MIRROR_TOKEN = "transport-mirror-token";
    const month = "2026-12";
    const sampleJpeg = makeSampleJpeg(0x77);
    const sampleHash = createHash("sha256").update(sampleJpeg).digest("hex");
    const sampleBase64 = Buffer.from(sampleJpeg).toString("base64");

    for (const kind of ["http", "proxy"] as const) {
      const donorR2 = makeMockDonorPhotoBucket();
      const wirePayloads: Array<typeof EngineFetchPayloadJson.Type> = [];
      const directFetchUrls: string[] = [];

      const remoteTransport = createRemoteEngineFetchAdapter(kind, (body) => {
        const req = Schema.decodeUnknownSync(EngineFetchPayloadJson)(body);
        wirePayloads.push(req);

        if (req.url === "https://yard.example/photos/ok.jpg") {
          return Effect.succeed({
            status: 200,
            text: JSON.stringify({
              ok: true,
              status: 200,
              finalUrl: "https://cdn.example/photos/ok.jpg",
              headers: {
                "content-type": "image/jpeg",
                "content-length": String(sampleJpeg.byteLength),
              },
              setCookies: [],
              body: sampleBase64,
              bodyEncoding: "base64",
              bytes: sampleJpeg.byteLength,
            }),
          });
        }

        if (req.url === "https://yard.example/photos/too-big.jpg") {
          return Effect.succeed({
            status: 200,
            text: JSON.stringify({
              ok: false,
              failureKind: "truncated",
              url: req.url,
              detail: "Body exceeded 4000000 B (4000001 B).",
            }),
          });
        }

        if (req.url === "https://yard.example/photos/missing.jpg") {
          return Effect.succeed({
            status: 200,
            text: JSON.stringify({
              ok: true,
              status: 404,
              finalUrl: req.url,
              headers: { "content-type": "text/plain" },
              setCookies: [],
              body: "",
              bytes: 0,
            }),
          });
        }

        return Effect.succeed({
          status: 200,
          text: JSON.stringify({
            ok: false,
            failureKind: "network",
            url: req.url,
            detail: "Upstream reset",
          }),
        });
      });

      const mirror = createHostEnginePhotoMirror({
        mirrorUrl: MIRROR_ORIGIN,
        mirrorToken: MIRROR_TOKEN,
        appOrigin: MIRROR_ORIGIN,
        downloadTransport: remoteTransport,
        delayFn: async () => {},
        fetchImpl: async (input, init) => {
          const url = input instanceof URL ? input.href : input;
          directFetchUrls.push(`${(init?.method ?? "GET").toUpperCase()} ${url}`);
          const parsed = new URL(url);

          const rawBody =
            init?.body instanceof Uint8Array ? new Uint8Array(init.body) : new Uint8Array(0);

          const webReq = new Request(url, {
            method: init?.method ?? "PUT",
            headers: new Headers(init?.headers),
            body: rawBody,
          });

          const res = await Effect.runPromise(
            storeMirroredPhoto(parsed.pathname, donorR2.writer).pipe(
              Effect.provideService(
                HttpServerRequest.HttpServerRequest,
                HttpServerRequest.fromWeb(webReq),
              ),
            ),
          );

          return new Response(null, { status: res.status });
        },
      });

      const okRes = await Effect.runPromise(
        mirror.preserve({ sourceUrl: "https://yard.example/photos/ok.jpg" }, month),
      );

      expect(okRes).toEqual({
        kind: "preserved",
        imageUrl: `${MIRROR_ORIGIN}/api/inventory-photos/m/${month}/${sampleHash}`,
      });

      const oversizedRes = await Effect.runPromise(
        mirror.preserve({ sourceUrl: "https://yard.example/photos/too-big.jpg" }, month),
      );

      expect(oversizedRes.kind).toBe("oversized");

      const missingRes = await Effect.runPromise(
        mirror.preserve({ sourceUrl: "https://yard.example/photos/missing.jpg" }, month),
      );

      expect(missingRes).toEqual({ kind: "missing" });

      const netErr = await Effect.runPromise(
        Effect.result(
          mirror.preserve({ sourceUrl: "https://yard.example/photos/reset.jpg" }, month),
        ),
      );

      expect(Result.isFailure(netErr)).toBe(true);

      // Every photo download went over the bound remote transport with binaryBody: true and 4 MB cap.
      expect(wirePayloads).toHaveLength(4);
      expect(wirePayloads.every((p) => p.transport === kind)).toBe(true);
      expect(wirePayloads.every((p) => p.binaryBody === true)).toBe(true);
      expect(wirePayloads.every((p) => p.maxBodyBytes === 4_000_000)).toBe(true);
      expect(wirePayloads.every((p) => p.followRedirects === true)).toBe(true);
      expect(wirePayloads.every((p) => p.allowCrossHostRedirect === true)).toBe(true);

      // Direct fetchImpl ONLY handled the R2 PUT upload, never any yard image GETs.
      expect(directFetchUrls).toEqual([
        `PUT ${MIRROR_ORIGIN}/internal/mirrored-photos/${month}/${sampleHash}`,
      ]);
      expect(donorR2.keys()).toEqual([`mirrored-photos/${month}/${sampleHash}`]);
    }
  });

  test("mirrors JPEG/PNG photos to DonorPhotos R2 via engine-runner, deduplicates in-pass and across runs, serves identical public URLs, and handles errors non-fatally", async () => {
    const MIRROR_ORIGIN = "https://junkyardindex.com";
    const MIRROR_TOKEN = "test-mirror-token";
    const fixedNowMs = Date.parse(`${DAY}T12:00:00.000Z`);
    const day2NowMs = fixedNowMs + 86_400_000;
    const day3NowMs = fixedNowMs + 2 * 86_400_000;

    const day2 = Schema.decodeUnknownSync(IngestionDay)(
      new Date(day2NowMs).toISOString().slice(0, 10),
    );

    const day3 = Schema.decodeUnknownSync(IngestionDay)(
      new Date(day3NowMs).toISOString().slice(0, 10),
    );

    const month = formatUtcMonth(fixedNowMs);

    const jpegA = makeSampleJpeg(0x11);
    const pngB = makeSamplePng(0x22);
    const jpegAHash = createHash("sha256").update(jpegA).digest("hex");
    const pngBHash = createHash("sha256").update(pngB).digest("hex");

    const donorR2 = makeMockDonorPhotoBucket();
    const downloadCounts = new Map<string, number>();
    let uploadAttempts = 0;
    let failFirstJpegUpload = true;

    const mirrorFetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
      const url = input instanceof URL ? input.href : input;
      const parsed = new URL(url);

      if (parsed.origin === MIRROR_ORIGIN && parsed.pathname.startsWith(storeMirroredPhotoPath)) {
        const headers = new Headers(init?.headers);

        if (headers.get("authorization") !== `Bearer ${MIRROR_TOKEN}`) {
          return new Response(null, { status: 404 });
        }

        uploadAttempts += 1;

        if (failFirstJpegUpload && parsed.pathname.endsWith(jpegAHash)) {
          failFirstJpegUpload = false;

          return new Response(null, { status: 503 });
        }

        const rawBody =
          init?.body instanceof Uint8Array ? new Uint8Array(init.body) : new Uint8Array(0);

        const webReq = new Request(url, {
          method: init?.method ?? "PUT",
          headers,
          body: rawBody,
        });

        const serverRes = await Effect.runPromise(
          storeMirroredPhoto(parsed.pathname, donorR2.writer).pipe(
            Effect.provideService(
              HttpServerRequest.HttpServerRequest,
              HttpServerRequest.fromWeb(webReq),
            ),
          ),
        );

        return new Response(null, { status: serverRes.status });
      }

      downloadCounts.set(url, (downloadCounts.get(url) ?? 0) + 1);

      if (url === "https://api.yardsmartapp.com/redirect/car-1.jpg") {
        return new Response(null, {
          status: 302,
          headers: { location: "https://storage.googleapis.com/bucket/car-1.jpg?sig=short" },
        });
      }

      if (
        url === "https://storage.googleapis.com/bucket/car-1.jpg?sig=short" ||
        url === "https://storage.googleapis.com/bucket/car-same-bytes.jpg"
      ) {
        return new Response(new Uint8Array(jpegA), {
          status: 200,
          headers: { "content-type": "image/jpeg" },
        });
      }

      if (url === "https://utpap.example/photos/car-png.png") {
        return new Response(new Uint8Array(pngB), {
          status: 200,
          headers: { "content-type": "image/png" },
        });
      }

      if (url === "https://utpap.example/photos/missing.jpg") {
        return new Response("Not Found", { status: 404 });
      }

      if (url === "https://utpap.example/photos/oversized.jpg") {
        return new Response(new Uint8Array(16), {
          status: 200,
          headers: {
            "content-type": "image/jpeg",
            "content-length": "5000000",
          },
        });
      }

      if (url === "https://utpap.example/photos/bad-html.jpg") {
        return new Response("<html><body>".padEnd(200, "x") + "</body></html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      }

      if (url === "https://utpap.example/photos/server-error.jpg") {
        return new Response("Upstream Error", { status: 500 });
      }

      return new Response("Unexpected URL", { status: 404 });
    };

    const testYard = makeTestYard("utpap", "ogden-test", "Utah Test Yard");

    interface PhotoTestRow {
      readonly vin: string;
      readonly stock: string;
      readonly photoUrl: string;
    }

    const legacyHash = "a".repeat(64);
    const legacyPermanentUrl = `${MIRROR_ORIGIN}/api/inventory-photos/${legacyHash}`;

    const rows: readonly PhotoTestRow[] = [
      {
        vin: makeValidVin("1FAHP3FN", 1),
        stock: "STK-001",
        photoUrl: "https://api.yardsmartapp.com/redirect/car-1.jpg",
      },
      // Exact duplicate sourceUrl in the same pass: 0 extra downloads, 0 extra R2 PUTs.
      {
        vin: makeValidVin("1FAHP3FN", 2),
        stock: "STK-002",
        photoUrl: "https://api.yardsmartapp.com/redirect/car-1.jpg",
      },
      // Different sourceUrl with identical JPEG bytes (same sha256): downloads once, 0 extra R2 PUTs.
      {
        vin: makeValidVin("1FAHP3FN", 3),
        stock: "STK-003",
        photoUrl: "https://storage.googleapis.com/bucket/car-same-bytes.jpg",
      },
      // Distinct PNG photo: stored under mirrored-photos/YYYY-MM/<pngHash> with content-type image/png.
      {
        vin: makeValidVin("1FAHP3FN", 4),
        stock: "STK-004",
        photoUrl: "https://utpap.example/photos/car-png.png",
      },
      // Existing legacy permanent photo in prior run: reused with 0 downloads and 0 uploads.
      {
        vin: makeValidVin("1FAHP3FN", 5),
        stock: "STK-005",
        photoUrl: "https://utpap.example/photos/should-never-download.jpg",
      },
      // Non-fatal failure cases: 404, oversized, invalid magic bytes, and HTTP 500.
      {
        vin: makeValidVin("1FAHP3FN", 6),
        stock: "STK-006",
        photoUrl: "https://utpap.example/photos/missing.jpg",
      },
      {
        vin: makeValidVin("1FAHP3FN", 7),
        stock: "STK-007",
        photoUrl: "https://utpap.example/photos/oversized.jpg",
      },
      {
        vin: makeValidVin("1FAHP3FN", 8),
        stock: "STK-008",
        photoUrl: "https://utpap.example/photos/bad-html.jpg",
      },
      {
        vin: makeValidVin("1FAHP3FN", 9),
        stock: "STK-009",
        photoUrl: "https://utpap.example/photos/server-error.jpg",
      },
    ];

    const photoMirrorSource: SourceDefinition<PhotoTestRow, undefined> = {
      source: "utpap",
      yards: { kind: "static", yards: [testYard.def] },
      site: {
        baseUrl: "https://utpap.example",
        platform: "utpap",
        transport: "http",
      },
      start: () => ({
        pages: [
          {
            key: "listing::ogden-test",
            kind: "listing",
            url: "https://utpap.example/inventory.json",
            expectedMime: "application/json",
            yardCode: testYard.def.code,
          },
        ],
        initialState: undefined,
      }),
      read: () => ({
        cars: rows.map((row) => ({
          yardCode: testYard.def.code,
          identityKey: row.stock,
          row,
          photoMirror: { sourceUrl: row.photoUrl },
        })),
      }),
      toVehicle: (row, yard) =>
        VehicleResult.accepted({
          source: "utpap",
          vin: row.vin,
          year: 2016,
          make: "Ford",
          model: "Focus",
          color: "Blue",
          stockNumber: row.stock,
          // Intentionally leak upstream URL here to prove engine fails closed on errors.
          imageUrl: row.photoUrl,
          availableDate: DAY,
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
          detailsUrl: yard.websiteUrl,
          partsUrl: null,
          pricesUrl: null,
          engine: null,
          trim: null,
          transmission: null,
        }),
    };

    const httpAdapter: TransportAdapter = {
      kind: "http",
      name: "mock-http",
      send: (req) =>
        Effect.succeed({
          status: 200,
          finalUrl: req.url,
          headers: { "content-type": "application/json" },
          body: "{}",
          bytes: 2,
        } satisfies TransportRawResponse),
    };

    const registered = registerEngineSource(photoMirrorSource);
    const engineR2 = createMemoryR2Bucket();

    const hostPhotoMirror = resolveHostEnginePhotoMirror({
      mirrorUrl: `${MIRROR_ORIGIN}/`,
      mirrorToken: MIRROR_TOKEN,
      appOrigin: MIRROR_ORIGIN,
      fetchImpl: mirrorFetch,
      delayFn: async () => {},
    });

    expect(hostPhotoMirror).toBeDefined();

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* setupSchema;
        const sql = yield* SqlClient.SqlClient;
        const dbLayer = Layer.succeed(SqlClient.SqlClient, sql);

        yield* seedSourceCensusBaseline({
          source: "utpap",
          runId: "seed-utpap-photo-mirror",
          publishedAt: PRIOR_PUBLISHED_AT,
          accepted: 1,
          sha256: "e".repeat(64),
          yards: [{ code: testYard.census.code, accepted: 1 }],
        });

        // Seed car 5 with a permanent legacy /api/inventory-photos/<hash> URL.
        const legacyCar = rows[4];

        if (legacyCar === undefined) throw new Error("Expected legacy test row.");

        yield* seedYardWithVehicles({
          yard: testYard.census,
          vehicles: [
            {
              source: "utpap",
              vin: legacyCar.vin,
              year: 2016,
              make: "Ford",
              model: "Focus",
              color: "Blue",
              stockNumber: legacyCar.stock,
              imageUrl: legacyPermanentUrl,
              availableDate: DAY,
              locationCode: testYard.census.code,
              locationName: testYard.census.name,
              locationCity: testYard.census.city,
              state: testYard.def.stateName,
              stateAbbr: testYard.census.state,
              lat: testYard.census.lat ?? 0,
              lng: testYard.census.lng ?? 0,
              section: null,
              row: "1",
              space: null,
              detailsUrl: testYard.census.websiteUrl,
              partsUrl: null,
              pricesUrl: null,
              engine: null,
              trim: null,
              transmission: null,
            },
          ],
        });

        const runner = createUnifiedEngineChunkRunner({
          registered,
          bucket: engineR2.bucket,
          transports: createEngineTransportRegistry({ httpAdapter }),
          photoMirror: hostPhotoMirror,
          loadPriorRun: () =>
            loadEnginePriorRunSnapshot("utpap").pipe(
              Effect.provide(dbLayer),
              Effect.mapError((err) => ({ message: err.message, transient: err.transient })),
            ),
          now: () => fixedNowMs,
          sleep: () => Effect.void,
        });

        const day1Outcome = yield* runSourceDailyIngestion({
          source: "utpap",
          day: DAY,
          runId: "photo-mirror-day1",
          runner,
          saveCensus: publishSourceCensus,
          progressStore: createProgressStore(engineR2.bucket),
        });

        expect(day1Outcome.status).toBe("published");

        // Exact R2 key layout and content types in mock DonorPhotos bucket; donor-photos/ untouched.
        const expectedJpegKey = `mirrored-photos/${month}/${jpegAHash}`;
        const expectedPngKey = `mirrored-photos/${month}/${pngBHash}`;

        expect(donorR2.keys()).toEqual([expectedJpegKey, expectedPngKey].sort());
        expect(donorR2.objects.get(expectedJpegKey)?.contentType).toBe("image/jpeg");
        expect(donorR2.objects.get(expectedPngKey)?.contentType).toBe("image/png");
        expect(donorR2.putCount()).toBe(2);
        // 1 initial 503 + 1 retry for jpegA + 1 PUT for pngB = 3 upload attempts; duplicate hash skipped PUT.
        expect(uploadAttempts).toBe(3);

        // In-pass dedup: car-1 and car-2 shared sourceUrl (1 download); car-5 reused legacy URL (0 downloads).
        expect(downloadCounts.get("https://api.yardsmartapp.com/redirect/car-1.jpg")).toBe(1);
        expect(
          downloadCounts.get("https://storage.googleapis.com/bucket/car-1.jpg?sig=short"),
        ).toBe(1);
        expect(downloadCounts.get("https://storage.googleapis.com/bucket/car-same-bytes.jpg")).toBe(
          1,
        );
        expect(downloadCounts.get("https://utpap.example/photos/car-png.png")).toBe(1);
        expect(downloadCounts.get("https://utpap.example/photos/should-never-download.jpg")).toBe(
          undefined,
        );

        const expectedJpegUrl = `${MIRROR_ORIGIN}/api/inventory-photos/m/${month}/${jpegAHash}`;
        const expectedPngUrl = `${MIRROR_ORIGIN}/api/inventory-photos/m/${month}/${pngBHash}`;

        const publishedRows = yield* sql<{
          readonly stock_number: string;
          readonly image_url: string | null;
        }>`SELECT stock_number, image_url FROM inventory.vehicle WHERE source = 'utpap' AND missing_since_at IS NULL ORDER BY stock_number`;

        const byStock = new Map(publishedRows.map((r) => [r.stock_number, r.image_url]));

        expect(byStock.get("STK-001")).toBe(expectedJpegUrl);
        expect(byStock.get("STK-002")).toBe(expectedJpegUrl);
        expect(byStock.get("STK-003")).toBe(expectedJpegUrl);
        expect(byStock.get("STK-004")).toBe(expectedPngUrl);
        expect(byStock.get("STK-005")).toBe(legacyPermanentUrl);
        // Non-fatal failures fail closed to null and NEVER leak expiring upstream URLs.
        expect(byStock.get("STK-006")).toBeNull();
        expect(byStock.get("STK-007")).toBeNull();
        expect(byStock.get("STK-008")).toBeNull();
        expect(byStock.get("STK-009")).toBeNull();

        // Public photo handler serves the exact mirrored URLs back from DonorPhotos R2.
        const publicJpegRes = yield* preservedPhotoResponse(
          `/api/inventory-photos/m/${month}/${jpegAHash}`,
          donorR2.reader,
        ).pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(new Request(expectedJpegUrl)),
          ),
        );

        expect(publicJpegRes.status).toBe(200);
        expect(publicJpegRes.headers["content-type"]).toBe("image/jpeg");
        expect(publicJpegRes.headers.etag).toBe(`"${jpegAHash}"`);

        const publicPngRes = yield* preservedPhotoResponse(
          `/api/inventory-photos/m/${month}/${pngBHash}`,
          donorR2.reader,
        ).pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(new Request(expectedPngUrl)),
          ),
        );

        expect(publicPngRes.status).toBe(200);
        expect(publicPngRes.headers["content-type"]).toBe("image/png");
        expect(publicPngRes.headers.etag).toBe(`"${pngBHash}"`);

        // Second day run with fresh mirror instance: priorRun reuses all 5 mirrored/legacy photos with 0 downloads/PUTs.
        const day2Downloads: string[] = [];
        const day2PutsBefore = donorR2.putCount();

        const day2Mirror = createHostEnginePhotoMirror({
          mirrorUrl: MIRROR_ORIGIN,
          mirrorToken: MIRROR_TOKEN,
          appOrigin: MIRROR_ORIGIN,
          delayFn: async () => {},
          fetchImpl: async (input, init) => {
            const url = input instanceof URL ? input.href : input;

            if ((init?.method ?? "GET").toUpperCase() === "GET") {
              day2Downloads.push(url);
            }

            return mirrorFetch(input, init);
          },
        });

        const day2Runner = createUnifiedEngineChunkRunner({
          registered,
          bucket: engineR2.bucket,
          transports: createEngineTransportRegistry({ httpAdapter }),
          photoMirror: day2Mirror,
          loadPriorRun: () =>
            loadEnginePriorRunSnapshot("utpap").pipe(
              Effect.provide(dbLayer),
              Effect.mapError((err) => ({ message: err.message, transient: err.transient })),
            ),
          now: () => day2NowMs,
          sleep: () => Effect.void,
        });

        const day2Chunk = yield* day2Runner.runChunk({
          source: "utpap",
          day: day2,
          runId: "photo-mirror-day2",
        });

        expect(day2Chunk.status).toBe("complete");
        expect(donorR2.putCount()).toBe(day2PutsBefore);
        expect(day2Downloads.some((u) => u.includes("car-1.jpg"))).toBe(false);
        expect(day2Downloads.some((u) => u.includes("car-same-bytes.jpg"))).toBe(false);
        expect(day2Downloads.some((u) => u.includes("car-png.png"))).toBe(false);
        expect(day2Downloads.some((u) => u.includes("should-never-download.jpg"))).toBe(false);

        const day2ByStock = new Map(
          day2Chunk.vehicles.map((v) => [v.stockNumber ?? "", v.imageUrl]),
        );

        expect(day2ByStock.get("STK-001")).toBe(expectedJpegUrl);
        expect(day2ByStock.get("STK-002")).toBe(expectedJpegUrl);
        expect(day2ByStock.get("STK-003")).toBe(expectedJpegUrl);
        expect(day2ByStock.get("STK-004")).toBe(expectedPngUrl);
        expect(day2ByStock.get("STK-005")).toBe(legacyPermanentUrl);
        expect(day2ByStock.get("STK-006")).toBeNull();

        // Unconfigured photoMirror (preview mode): reuses existing mirrored URLs and never leaks expiring URLs.
        const previewRunner = createUnifiedEngineChunkRunner({
          registered,
          bucket: engineR2.bucket,
          transports: createEngineTransportRegistry({ httpAdapter }),
          photoMirror: undefined,
          loadPriorRun: () =>
            loadEnginePriorRunSnapshot("utpap").pipe(
              Effect.provide(dbLayer),
              Effect.mapError((err) => ({ message: err.message, transient: err.transient })),
            ),
          now: () => day3NowMs,
          sleep: () => Effect.void,
        });

        const previewChunk = yield* previewRunner.runChunk({
          source: "utpap",
          day: day3,
          runId: "photo-mirror-preview",
        });

        expect(previewChunk.status).toBe("complete");
        expect(donorR2.putCount()).toBe(day2PutsBefore);

        const previewByStock = new Map(
          previewChunk.vehicles.map((v) => [v.stockNumber ?? "", v.imageUrl]),
        );

        expect(previewByStock.get("STK-001")).toBe(expectedJpegUrl);
        expect(previewByStock.get("STK-004")).toBe(expectedPngUrl);
        expect(previewByStock.get("STK-005")).toBe(legacyPermanentUrl);
        expect(previewByStock.get("STK-006")).toBeNull();
      }).pipe(Effect.provide(PgliteClient.layer({}))),
    );
  });

  test("dormant photo-mirroring source (jacksused) mirrors signed CloudFront thumbnails through engine-runner while staying outside UNIFIED_ENGINE_LIVE_SOURCES", async () => {
    expect(isUnifiedEngineLiveSource("jacksused")).toBe(false);
    expect(isUnifiedEngineLiveSource("chesterfield")).toBe(false);
    expect(isUnifiedEngineLiveSource("utpap")).toBe(false);
    expect(isUnifiedEngineLiveSource("vinplus")).toBe(false);

    const MIRROR_ORIGIN = "https://junkyardindex.com";
    const MIRROR_TOKEN = "jacksused-test-token";
    const fixedNowMs = Date.parse(`${DAY}T12:00:00.000Z`);
    const month = formatUtcMonth(fixedNowMs);
    const sampleJpeg = makeSampleJpeg(0x55);
    const sampleHash = createHash("sha256").update(sampleJpeg).digest("hex");
    const donorR2 = makeMockDonorPhotoBucket();

    const signedThumbUrl =
      "https://d2rrvalurn5cgi.cloudfront.net/vehicles/cincinnati/car-000.jpg?Expires=1798632000&Signature=abc&Key-Pair-Id=K123";

    const syntheticCheckDigitVin = (prefix8: string, suffix8: string): string => {
      for (const check of "0123456789X") {
        const candidate = `${prefix8}${check}${suffix8}`;

        if (inventoryVinWithCheckDigit(candidate, "") === candidate) return candidate;
      }

      throw new Error(`No valid ISO 3779 check digit for ${prefix8}_${suffix8}.`);
    };

    const totalVehicles = 300;

    const pages: readonly string[] = [1, 2, 3].map((pageNum) => {
      const start = (pageNum - 1) * 100;

      const results = Array.from({ length: 100 }, (_, offset) => {
        const idx = start + offset;
        const vin = syntheticCheckDigitVin("5TDZA22C", `6S${String(600000 + idx)}`);
        const uuid = `00000000-0000-4000-8000-${String(idx + 1).padStart(12, "0")}`;

        return {
          id: uuid,
          stock_number: `J${String(10000 + idx)}`,
          vin,
          year: 2012,
          make: "TOYOTA",
          model: "SIENNA",
          color: "Silver",
          engine_size: "3.5L V6",
          transmission: "Automatic",
          location_display: "Row 4",
          current_yard: { id: 1, name: "Cincinnati" },
          date_received: `${DAY}T00:00:00Z`,
          listing_thumbnail: idx < 2 ? { image_url: signedThumbUrl } : null,
          images: [],
        };
      });

      return JSON.stringify({
        count: totalVehicles,
        next:
          pageNum < 3
            ? `https://www.jacksusedautoparts.com/api/v1/vehicles/public-vehicles/?page=${pageNum + 1}&page_size=100`
            : null,
        previous:
          pageNum > 1
            ? `https://www.jacksusedautoparts.com/api/v1/vehicles/public-vehicles/?page=${pageNum - 1}&page_size=100`
            : null,
        results,
      });
    });

    const httpAdapter: TransportAdapter = {
      kind: "http",
      name: "mock-jacksused-http",
      send: (req) => {
        const parsed = new URL(req.url);
        const pageParam = Number(parsed.searchParams.get("page") ?? "1");
        const body = pages[pageParam - 1] ?? "{}";

        return Effect.succeed({
          status: 200,
          finalUrl: req.url,
          headers: { "content-type": "application/json" },
          body,
          bytes: Buffer.byteLength(body, "utf8"),
        } satisfies TransportRawResponse);
      },
    };

    let thumbDownloads = 0;

    const photoMirror = createHostEnginePhotoMirror({
      mirrorUrl: MIRROR_ORIGIN,
      mirrorToken: MIRROR_TOKEN,
      appOrigin: MIRROR_ORIGIN,
      delayFn: async () => {},
      fetchImpl: async (input, init) => {
        const url = input instanceof URL ? input.href : input;
        const parsed = new URL(url);

        if (parsed.origin === MIRROR_ORIGIN && parsed.pathname.startsWith(storeMirroredPhotoPath)) {
          const headers = new Headers(init?.headers);

          if (headers.get("authorization") !== `Bearer ${MIRROR_TOKEN}`) {
            return new Response(null, { status: 404 });
          }

          const rawBody =
            init?.body instanceof Uint8Array ? new Uint8Array(init.body) : new Uint8Array(0);

          const webReq = new Request(url, {
            method: init?.method ?? "PUT",
            headers,
            body: rawBody,
          });

          const res = await Effect.runPromise(
            storeMirroredPhoto(parsed.pathname, donorR2.writer).pipe(
              Effect.provideService(
                HttpServerRequest.HttpServerRequest,
                HttpServerRequest.fromWeb(webReq),
              ),
            ),
          );

          return new Response(null, { status: res.status });
        }

        if (url === signedThumbUrl) {
          thumbDownloads += 1;

          return new Response(new Uint8Array(sampleJpeg), {
            status: 200,
            headers: { "content-type": "image/jpeg" },
          });
        }

        return new Response("Not Found", { status: 404 });
      },
    });

    const engineR2 = createMemoryR2Bucket();
    const registered = registerEngineSource(JACKSUSED_SOURCE);

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* setupSchema;
        const sql = yield* SqlClient.SqlClient;
        const dbLayer = Layer.succeed(SqlClient.SqlClient, sql);

        yield* seedSourceCensusBaseline({
          source: "jacksused",
          runId: "seed-jacksused-photo-mirror",
          publishedAt: PRIOR_PUBLISHED_AT,
          accepted: 300,
          sha256: "f".repeat(64),
          yards: [{ code: "cincinnati", accepted: 300 }],
        });

        const runner = createUnifiedEngineChunkRunner({
          registered,
          bucket: engineR2.bucket,
          transports: createEngineTransportRegistry({ httpAdapter }),
          photoMirror,
          loadPriorRun: () =>
            loadEnginePriorRunSnapshot("jacksused").pipe(
              Effect.provide(dbLayer),
              Effect.mapError((err) => ({ message: err.message, transient: err.transient })),
            ),
          now: () => fixedNowMs,
          sleep: () => Effect.void,
        });

        const outcome = yield* runSourceDailyIngestion({
          source: "jacksused",
          day: DAY,
          runId: "jacksused-photo-mirror-test",
          runner,
          saveCensus: publishSourceCensus,
          progressStore: createProgressStore(engineR2.bucket),
        });

        expect(outcome.status).toBe("published");
        // 2 cars shared signedThumbUrl: 1 download and 1 R2 PUT via in-pass dedup.
        expect(thumbDownloads).toBe(1);
        expect(donorR2.putCount()).toBe(1);
        expect(donorR2.keys()).toEqual([`mirrored-photos/${month}/${sampleHash}`]);

        const expectedPublicUrl = `${MIRROR_ORIGIN}/api/inventory-photos/m/${month}/${sampleHash}`;

        const mirroredRows = yield* sql<{
          readonly stock_number: string;
          readonly image_url: string | null;
        }>`SELECT stock_number, image_url FROM inventory.vehicle WHERE source = 'jacksused' AND stock_number IN ('J10000', 'J10001', 'J10002') ORDER BY stock_number`;

        expect(mirroredRows).toEqual([
          { stock_number: "J10000", image_url: expectedPublicUrl },
          { stock_number: "J10001", image_url: expectedPublicUrl },
          { stock_number: "J10002", image_url: null },
        ]);
      }).pipe(Effect.provide(PgliteClient.layer({}))),
    );
  });

  const yardConnectMakes = Array.from(
    { length: 16 },
    (_, i) => `<option value="Make${i}">Make${i}</option>`,
  ).join("");

  function yardConnectTable(count: number, offset: number) {
    const rows = Array.from({ length: count }, (_, i) => {
      const stock = String(offset + i).padStart(12, "0");

      return `<tr><td><svg data-stock-number="${stock}"></svg></td><td>Honda</td><td>Civic</td><td>2014</td><td>YARD 201</td><td>${DAY}</td></tr>`;
    });

    return `<table class="yardconnect-vehicles-table"><tr><th>Image</th><th>Make</th><th>Model</th><th>Year</th><th>Yard Row</th><th>Date Set</th></tr>${rows.join("")}</table>`;
  }

  const yardConnectSeeds = {
    upickitaz: seedUpickitazCensusBaseline,
    genesismetalrecycling: seedGenesismetalrecyclingCensusBaseline,
    wangelinsparts: seedWangelinspartsCensusBaseline,
  };

  async function publishYardConnect(
    source: keyof typeof yardConnectSeeds,
    serve: (request: typeof EngineFetchPayloadJson.Type) => string,
  ) {
    const r2 = createMemoryR2Bucket();

    const config = ConfigProvider.layer(
      ConfigProvider.fromUnknown({
        INGESTION_CONTAINER_SECRET: "test-secret",
        INGESTION_ENABLED_SOURCES: source,
      }),
    );

    const missing = () => Effect.succeed<{ readonly status: "missing" }>({ status: "missing" });

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        yield* setupSchema;

        yield* yardConnectSeeds[source];
        const sql = yield* SqlClient.SqlClient;
        const dbLayer = Layer.succeed(SqlClient.SqlClient, sql);

        const [baseline] = yield* sql`
          SELECT accepted, yard_counts, published_at < ${Date.parse(DAY)} AS before_today
          FROM inventory.source_census_baseline WHERE source=${source}`;

        const run = () =>
          runDuePass(
            { day: DAY, requestedSources: [source], republish: false },
            dbLayer,
            () => Effect.die("Unexpected legacy HTTP request"),
            () => Effect.die("Unexpected legacy container request"),
            () => Effect.void,
            () => Effect.void,
            () => Effect.void,
            () => Effect.succeed(true),
            missing,
            (name) => createSourceProgressStore(r2.bucket, name),
            { load: missing, save: () => Effect.void },
            { load: missing, merge: () => Effect.void, reserve: () => Effect.void },
            { load: () => Effect.succeed([]), merge: () => Effect.void },
            { load: missing, merge: () => Effect.void },
            { load: () => Effect.succeed({}), save: () => Effect.void },
            () => Effect.succeed({}),
            () => Effect.void,
            () => Effect.succeed(false),
            {
              saveCensus: publishSourceCensus,
              engineBucket: r2.bucket,
              engineSleep: () => Effect.void,
              callHttpWorkerEngineFetch: (body) => {
                const req = Schema.decodeUnknownSync(EngineFetchPayloadJson)(body);
                const html = serve(req);

                return Effect.succeed({
                  status: 200,
                  text: JSON.stringify({
                    ok: true,
                    status: 200,
                    finalUrl: req.url,
                    headers: { "content-type": "text/html; charset=utf-8" },
                    setCookies: [],
                    body: html,
                    bodyEncoding: "utf8",
                    bytes: Buffer.byteLength(html),
                  }),
                });
              },
            },
          );

        const first = yield* run();
        const second = yield* run();

        const published = yield* sql`
          SELECT location_code, count(*)::int AS total, min(vin) AS first_key
          FROM inventory.vehicle WHERE source=${source} AND first_sighting='yard_backfill'
          AND missing_since_at IS NULL GROUP BY location_code ORDER BY location_code`;

        const [search] = yield* sql`
          SELECT count(*)::int AS total, count(*) FILTER (WHERE alert_eligible)::int AS alerts
          FROM search.vehicle WHERE source=${source}`;

        return { baseline, first, second, published, search };
      }).pipe(Effect.provide(Layer.mergeAll(PgliteClient.layer({}), config))),
    );

    expect(r2.keys().filter((key) => key.startsWith(`engine-parts/${DAY}/${source}/`))).toEqual([]);

    return result;
  }

  for (const { source, code, accepted } of [
    { source: "genesismetalrecycling", code: "MADISON", accepted: 290 },
    { source: "wangelinsparts", code: "DAVENPORT", accepted: 135 },
  ] satisfies { source: keyof typeof yardConnectSeeds; code: string; accepted: number }[]) {
    test(`${source} backfills ${code} through the HTTP Worker without arrival alerts`, async () => {
      const searchUrl = `https://${source}.com/inventory-search/`;
      const ajaxUrl = `https://${source}.com/wp-admin/admin-ajax.php`;
      const requests: string[] = [];

      const result = await publishYardConnect(source, (request) => {
        requests.push(request.url);

        if (request.url === searchUrl) {
          return `<html><head><script>var yardconnectPublic = {"ajax_url":"${ajaxUrl}","nonce":"abc123"};</script></head>
          <body><select name="make">${yardConnectMakes}</select></body></html>`;
        }

        if (request.url === ajaxUrl) return yardConnectTable(accepted, 1);
        throw new Error(`Unexpected ${source} request`);
      });

      expect(result.baseline).toEqual({
        accepted,
        yard_counts: [{ code, accepted }],
        before_today: true,
      });
      expect(result.first.outcomes).toMatchObject([{ source, status: "published", accepted }]);
      expect(result.second.dueCount).toBe(0);
      expect(result.published).toEqual([
        {
          location_code: code,
          total: accepted,
          first_key: `~nv1:${source}:${code}:000000000001:g1`,
        },
      ]);
      expect(result.search).toEqual({ total: accepted, alerts: 0 });
      expect(requests).toEqual([searchUrl, ajaxUrl]);
    }, 30_000);
  }

  test("upickitaz publishes both lots through the HTTP Worker as backfill without arrival alerts", async () => {
    const lots = [
      { name: "Flagstaff", path: "flagstaff", count: 782, offset: 10000, nonce: "aa1234" },
      { name: "Prescott Valley", path: "prescott", count: 1601, offset: 20000, nonce: "bb5678" },
    ];

    const ajaxUrl = "https://upickitaz.com/wp-admin/admin-ajax.php";
    const requests: string[] = [];

    const serve = (request: typeof EngineFetchPayloadJson.Type) => {
      const params = new URLSearchParams(request.body);
      const isListing = request.url === ajaxUrl;

      const lot = lots.find((item) =>
        isListing
          ? params.get("lot") === item.name && params.get("nonce") === item.nonce
          : request.url === `https://upickitaz.com/search-inventory-${item.path}/`,
      );

      if (lot === undefined) throw new Error("Unexpected U-Pick-It request");
      requests.push(request.url);

      if (isListing === false) {
        return `<html><head><script>var yardconnectPublic = {"ajax_url":"${ajaxUrl}","nonce":"${lot.nonce}"};</script></head>
          <body><input type="hidden" name="lot" value="${lot.name}"/><select name="make">${yardConnectMakes}</select></body></html>`;
      }

      return yardConnectTable(lot.count, lot.offset);
    };

    const result = await publishYardConnect("upickitaz", serve);
    expect(result.first.outcomes).toMatchObject([
      { source: "upickitaz", status: "published", accepted: 2383 },
    ]);
    expect(result.second.dueCount).toBe(0);
    expect(result.published).toEqual([
      {
        location_code: "FLAGSTAFF",
        total: 782,
        first_key: "~nv1:upickitaz:FLAGSTAFF:000000010000:g1",
      },
      {
        location_code: "PRESCOTT VALLEY",
        total: 1601,
        first_key: "~nv1:upickitaz:PRESCOTT%20VALLEY:000000020000:g1",
      },
    ]);
    expect(result.search).toEqual({ total: 2383, alerts: 0 });
    expect(requests).toEqual([
      "https://upickitaz.com/search-inventory-flagstaff/",
      ajaxUrl,
      "https://upickitaz.com/search-inventory-prescott/",
      ajaxUrl,
    ]);
  }, 30_000);

  test("upullitne clears stale yard_arrival_baseline via migration 83, resolves multi-page grid cards and R2 photo mirroring through runDuePass as yard_backfill without legacy TAP or yardsmartapp URL leaks", async () => {
    const SEARCH_URL = "https://upullitne.com/search-inventory/";
    const AJAX_URL = "https://upullitne.com/wp-admin/admin-ajax.php";
    const MIRROR_ORIGIN = "https://junkyardindex.com";
    const MIRROR_TOKEN = "upullitne-test-token";
    const NONCE = "abcdef1234";
    const SIG = "f".repeat(40);
    const PAGE_PARAM_KEY = "paged_yardconnect-global-1";
    const PAGE_SIZE = 24;
    const month = formatUtcMonth(NOW_MS);
    const sampleJpeg = makeSampleJpeg(0x77);
    const sampleHash = createHash("sha256").update(sampleJpeg).digest("hex");
    const donorR2 = makeMockDonorPhotoBucket();

    const makeSignedYardSmartUrl = (label: string): string => {
      const blobPayload = Buffer.from(
        JSON.stringify({
          _rails: {
            message: label,
            exp: "2027-01-01T00:00:00.000Z",
            pur: "blob_id",
          },
        }),
        "utf8",
      ).toString("base64");

      const variationPayload = Buffer.from(
        JSON.stringify({ _rails: { message: "thumb", exp: null, pur: "variation" } }),
        "utf8",
      ).toString("base64");

      return `https://api.yardsmartapp.com/rails/active_storage/representations/redirect/${blobPayload}--${SIG}/${variationPayload}--${SIG}/image.jpg`;
    };

    const signedYardSmartUrl = makeSignedYardSmartUrl("upullitne-des-moines-0");

    const makes = [
      "Acura",
      "Audi",
      "BMW",
      "Buick",
      "Cadillac",
      "Chevrolet",
      "Chrysler",
      "Dodge",
      "Ford",
      "GMC",
      "Honda",
      "Hyundai",
      "Jeep",
      "Kia",
      "Nissan",
      "Toyota",
    ];

    const bootstrapHtml = `<!doctype html><html><head><script>var yardconnectPublic = ${JSON.stringify(
      {
        ajax_url: AJAX_URL,
        nonce: NONCE,
      },
    )};</script></head><body>
      <select name="location">
        <option value="">All Locations</option>
        <option value="Des Moines">Des Moines</option>
        <option value="Lincoln">Lincoln</option>
        <option value="North">Omaha North</option>
        <option value="South">Omaha South</option>
      </select>
      <select name="make">
        <option value="">Select Make</option>
        ${makes.map((m) => `<option value="${m}">${m}</option>`).join("")}
      </select>
    </body></html>`;

    const yardSpecs = [
      { param: "Lincoln", label: "Lincoln", code: "LINCOLN", count: 275, stockBase: 100000 },
      { param: "North", label: "Omaha North", code: "OMAHA NORTH", count: 225, stockBase: 200000 },
      { param: "South", label: "Omaha South", code: "OMAHA SOUTH", count: 275, stockBase: 300000 },
      {
        param: "Des Moines",
        label: "Des Moines",
        code: "DES MOINES",
        count: 205,
        stockBase: 400000,
      },
    ] as const;

    const makeYardAjaxHtml = (spec: (typeof yardSpecs)[number], pageNumber: number): string => {
      const rows: string[] = [];
      const cards: string[] = [];
      const sliceStart = (pageNumber - 1) * PAGE_SIZE;
      const sliceEnd = Math.min(spec.count, sliceStart + PAGE_SIZE);
      const maxPage = Math.ceil(spec.count / PAGE_SIZE);

      for (let i = 0; i < spec.count; i += 1) {
        const stock = String(spec.stockBase + i).padStart(12, "0");
        const hasPhoto = spec.code === "DES MOINES" && i === 0;
        // Force page 2 lookup for DES MOINES index 25 (no table data-stock-number).
        const noImagePlaceholder = spec.code === "DES MOINES" && i === 25;
        const year = 2010 + (i % 10);
        const make = "Honda";
        const model = "Civic";
        const rowName = `YARD ${100 + (i % 20)}`;

        const thumb = noImagePlaceholder
          ? `<span class="thumbnail-wrapper"><img class="yardconnect-no-image-placeholder" src="https://upullitne.com/wp-content/uploads/placeholder.webp" /></span>`
          : hasPhoto
            ? `<span class="thumbnail-wrapper"><svg class="vehicle-thumbnail-icon" data-stock-number="${stock}" data-full="${signedYardSmartUrl}"></svg></span>`
            : `<span class="thumbnail-wrapper"><svg class="vehicle-thumbnail-icon" data-stock-number="${stock}"></svg></span>`;

        rows.push(
          `<tr><td class="thumbnail">${thumb}</td><td>${spec.label}</td><td>${make}</td><td>${model}</td><td>${year}</td><td>SILVER</td><td>Sedan</td><td>1.8L 4cyl</td><td>${rowName}</td><td>12/30/26</td></tr>`,
        );

        if (i >= sliceStart && i < sliceEnd) {
          cards.push(
            `<div class="yardconnect-vehicle-card"><div class="yardconnect-vehicle-card-img" data-stock-number="${stock}"></div><div class="yardconnect-vehicle-info"><h3 class="yardconnect-card-title">${year} ${make} ${model}</h3><p class="yardconnect-card-details"><strong>Location:</strong> ${spec.label}</p><p class="yardconnect-card-details"><strong>Yard Row:</strong> ${rowName}</p></div></div>`,
          );
        }
      }

      const paginationLinks =
        pageNumber === 1
          ? `<span aria-current="page" class="page-numbers current">1</span><a class="page-numbers" href="${SEARCH_URL}?${PAGE_PARAM_KEY}=2">2</a><a class="page-numbers" href="${SEARCH_URL}?${PAGE_PARAM_KEY}=${maxPage}">${maxPage}</a>`
          : `<a class="page-numbers" href="${SEARCH_URL}?${PAGE_PARAM_KEY}=1">1</a><span aria-current="page" class="page-numbers current">${pageNumber}</span><a class="page-numbers" href="${SEARCH_URL}?${PAGE_PARAM_KEY}=${maxPage}">${maxPage}</a>`;

      return `<div class="yardconnect-vehicles-wrapper"><div class="yardconnect-vehicles-table-view"><table class="yardconnect-vehicles-table"><thead><tr><th class="thumbnail">Image</th><th>Location</th><th>Make</th><th>Model</th><th>Year</th><th>Color</th><th>Body Style</th><th>Engine</th><th>Yard Row</th><th>Date Set</th></tr></thead><tbody>${rows.join("")}</tbody></table></div><div class="yardconnect-vehicles-grid-view"><div class="yardconnect-vehicles-grid">${cards.join("")}</div><div class="yardconnect-pagination">${paginationLinks}</div></div></div>`;
    };

    const specByParam = new Map<string, (typeof yardSpecs)[number]>(
      yardSpecs.map((spec) => [spec.param, spec]),
    );

    const httpFetchUrls: string[] = [];
    const ajaxRequests: Array<{ readonly location: string; readonly page: number }> = [];
    const containerCalls: string[] = [];
    const legacyCalls: string[] = [];
    let photoDownloads = 0;
    const r2 = createMemoryR2Bucket();
    const db = PgliteClient.layer({});

    const configLayer = ConfigProvider.layer(
      ConfigProvider.fromUnknown({
        INGESTION_CONTAINER_SECRET: "test-secret",
        INGESTION_ENABLED_SOURCES: "upullitne",
        DONOR_PHOTO_MIRROR_URL: MIRROR_ORIGIN,
        DONOR_PHOTO_MIRROR_TOKEN: MIRROR_TOKEN,
        NEXT_PUBLIC_APP_URL: MIRROR_ORIGIN,
      }),
    );

    const runPass = (dbLayer: Layer.Layer<SqlClient.SqlClient>, day: typeof IngestionDay.Type) =>
      runDuePass(
        { day, requestedSources: ["upullitne"], republish: false },
        dbLayer,
        () => {
          legacyCalls.push("http");

          return Effect.succeed({ status: 500, text: "upullitne must not use legacy TAP http" });
        },
        () => {
          legacyCalls.push("container");

          return Effect.succeed({ status: 500, text: "upullitne must not use legacy container" });
        },
        () => Effect.void,
        () => Effect.void,
        () => Effect.void,
        () => Effect.succeed(true),
        () => Effect.succeed({ status: "missing" as const }),
        (source) => createSourceProgressStore(r2.bucket, source),
        { load: () => Effect.succeed({ status: "missing" as const }), save: () => Effect.void },
        {
          load: () => Effect.succeed({ status: "missing" as const }),
          merge: () => Effect.void,
          reserve: () => Effect.void,
        },
        { load: () => Effect.succeed([]), merge: () => Effect.void },
        { load: () => Effect.succeed({ status: "missing" as const }), merge: () => Effect.void },
        { load: () => Effect.succeed({}), save: () => Effect.void },
        () => Effect.succeed({}),
        () => Effect.void,
        () => Effect.succeed(false),
        {
          saveCensus: publishSourceCensus,
          engineBucket: r2.bucket,
          engineSleep: () => Effect.void,
          photoMirrorFetch: async (input, init) => {
            const url = input instanceof URL ? input.href : input;
            const parsed = new URL(url);

            if (
              parsed.origin === MIRROR_ORIGIN &&
              parsed.pathname.startsWith(storeMirroredPhotoPath)
            ) {
              const headers = new Headers(init?.headers);

              if (headers.get("authorization") !== `Bearer ${MIRROR_TOKEN}`) {
                return new Response(null, { status: 404 });
              }

              const rawBody =
                init?.body instanceof Uint8Array ? new Uint8Array(init.body) : new Uint8Array(0);

              const webReq = new Request(url, {
                method: init?.method ?? "PUT",
                headers,
                body: rawBody,
              });

              const response = await Effect.runPromise(
                storeMirroredPhoto(parsed.pathname, donorR2.writer).pipe(
                  Effect.provideService(
                    HttpServerRequest.HttpServerRequest,
                    HttpServerRequest.fromWeb(webReq),
                  ),
                ),
              );

              return new Response(null, { status: response.status });
            }

            return new Response("not found", { status: 404 });
          },
          callContainerHealth: (slotName) => {
            containerCalls.push(`health:${slotName}`);

            return Effect.succeed({ status: 500, text: "upullitne must not warm container" });
          },
          callContainerEngineFetch: (slotName) => {
            containerCalls.push(`fetch:${slotName}`);

            return Effect.succeed({ status: 500, text: "upullitne must not use container" });
          },
          callHttpWorkerEngineFetch: (body) => {
            const req = Schema.decodeUnknownSync(EngineFetchPayloadJson)(body);
            httpFetchUrls.push(req.url);

            if (req.url === signedYardSmartUrl) {
              photoDownloads += 1;

              return Effect.succeed({
                status: 200,
                text: JSON.stringify({
                  ok: true,
                  status: 200,
                  finalUrl: "https://s3.amazonaws.com/yardsmart/des-moines-0.jpg",
                  headers: { "content-type": "image/jpeg" },
                  setCookies: [],
                  body: Buffer.from(sampleJpeg).toString("base64"),
                  bodyEncoding: "base64",
                  bytes: sampleJpeg.byteLength,
                }),
              });
            }

            if (req.url === SEARCH_URL) {
              return Effect.succeed({
                status: 200,
                text: JSON.stringify({
                  ok: true,
                  status: 200,
                  finalUrl: SEARCH_URL,
                  headers: { "content-type": "text/html; charset=utf-8" },
                  setCookies: [],
                  body: bootstrapHtml,
                  bodyEncoding: "utf8",
                  bytes: Buffer.byteLength(bootstrapHtml),
                }),
              });
            }

            const params = new URLSearchParams(req.body ?? "");
            const loc = params.get("location") ?? "";
            const page = Number.parseInt(params.get(PAGE_PARAM_KEY) ?? "1", 10);
            ajaxRequests.push({ location: loc, page });
            const spec = specByParam.get(loc);
            const html = spec ? makeYardAjaxHtml(spec, page) : "";

            return Effect.succeed({
              status: 200,
              text: JSON.stringify({
                ok: true,
                status: 200,
                finalUrl: AJAX_URL,
                headers: { "content-type": "text/html; charset=utf-8" },
                setCookies: [],
                body: html,
                bodyEncoding: "utf8",
                bytes: Buffer.byteLength(html),
              }),
            });
          },
        },
      );

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        yield* setupSchema;
        const sql = yield* SqlClient.SqlClient;
        const dbLayer = Layer.succeed(SqlClient.SqlClient, sql);

        // Pre-seed stale production-style yard_arrival_baseline rows for all 4 upullitne
        // yards (established_at = 0) plus an unrelated source to verify scoped cleanup.
        yield* sql`INSERT INTO inventory.yard_arrival_baseline(source, location_code, established_at)
          VALUES
            ('upullitne', 'DES MOINES', 0),
            ('upullitne', 'LINCOLN', 0),
            ('upullitne', 'OMAHA NORTH', 0),
            ('upullitne', 'OMAHA SOUTH', 0),
            ('joliet', 'joliet', 12345)`;

        yield* seedUpullitneCensusBaseline;
        // Re-running migration 83 remains idempotent.
        yield* seedUpullitneCensusBaseline;

        const baselinesAfterMigration = yield* sql<{
          readonly source: string;
          readonly location_code: string;
        }>`SELECT source, location_code FROM inventory.yard_arrival_baseline ORDER BY source, location_code`;

        const firstPass = yield* runPass(dbLayer, DAY);
        const secondPass = yield* runPass(dbLayer, DAY);

        const [countRow] = yield* sql<{
          readonly total: number;
          readonly backfill: number;
          readonly arrivals: number;
          readonly leaked: number;
        }>`
          SELECT
            count(*)::int AS total,
            count(*) FILTER (WHERE first_sighting = 'yard_backfill')::int AS backfill,
            count(*) FILTER (WHERE first_sighting = 'arrival')::int AS arrivals,
            count(*) FILTER (WHERE image_url LIKE '%yardsmartapp.com%')::int AS leaked
          FROM inventory.vehicle
          WHERE source = 'upullitne' AND missing_since_at IS NULL`;

        const [searchRow] = yield* sql<{
          readonly total: number;
          readonly alert_eligible: number;
        }>`
          SELECT
            count(*)::int AS total,
            count(*) FILTER (WHERE alert_eligible)::int AS alert_eligible
          FROM search.vehicle
          WHERE source = 'upullitne'`;

        const baselinesAfterPublish = yield* sql<{
          readonly location_code: string;
          readonly established_at: number;
        }>`
          SELECT location_code, established_at::float8 AS established_at
          FROM inventory.yard_arrival_baseline
          WHERE source = 'upullitne'
          ORDER BY location_code`;

        const [photoRow] = yield* sql<{
          readonly vin: string;
          readonly image_url: string | null;
        }>`
          SELECT vin, image_url FROM inventory.vehicle
          WHERE source = 'upullitne' AND location_code = 'DES MOINES' AND stock_number = '000000400000'`;

        const [page2Row] = yield* sql<{
          readonly vin: string;
          readonly first_sighting: string;
        }>`
          SELECT vin, first_sighting FROM inventory.vehicle
          WHERE source = 'upullitne' AND location_code = 'DES MOINES' AND stock_number = '000000400025'`;

        return {
          baselinesAfterMigration,
          baselinesAfterPublish,
          firstPass,
          secondPass,
          total: countRow?.total ?? 0,
          backfill: countRow?.backfill ?? 0,
          arrivals: countRow?.arrivals ?? 0,
          leaked: countRow?.leaked ?? 0,
          searchTotal: searchRow?.total ?? 0,
          alertEligible: searchRow?.alert_eligible ?? 0,
          photoRow,
          page2Row,
          r2Keys: r2.keys(),
        };
      }).pipe(Effect.provide(Layer.mergeAll(db, configLayer))),
    );

    expect(result.baselinesAfterMigration).toEqual([{ source: "joliet", location_code: "joliet" }]);

    const firstOutcome = result.firstPass.outcomes.find((o) => o.source === "upullitne");
    expect(firstOutcome?.status).toBe("published");
    expect(firstOutcome?.accepted).toBe(980);
    expect(result.secondPass.dueCount).toBe(0);
    expect(result.secondPass.outcomes).toEqual([]);
    expect(result.total).toBe(980);
    expect(result.backfill).toBe(980);
    expect(result.arrivals).toBe(0);
    expect(result.searchTotal).toBe(980);
    expect(result.alertEligible).toBe(0);
    expect(result.leaked).toBe(0);
    expect(result.baselinesAfterPublish.map((b) => b.location_code)).toEqual([
      "DES MOINES",
      "LINCOLN",
      "OMAHA NORTH",
      "OMAHA SOUTH",
    ]);
    expect(result.baselinesAfterPublish.every((b) => b.established_at > 0)).toBe(true);
    expect(result.photoRow).toEqual({
      vin: "~nv1:upullitne:DES%20MOINES:000000400000:g1",
      image_url: `${MIRROR_ORIGIN}/api/inventory-photos/m/${month}/${sampleHash}`,
    });
    expect(result.page2Row).toEqual({
      vin: "~nv1:upullitne:DES%20MOINES:000000400025:g1",
      first_sighting: "yard_backfill",
    });
    expect(ajaxRequests).toEqual([
      { location: "Lincoln", page: 1 },
      { location: "North", page: 1 },
      { location: "South", page: 1 },
      { location: "Des Moines", page: 1 },
      { location: "Des Moines", page: 2 },
    ]);
    expect(photoDownloads).toBe(1);
    expect(donorR2.keys()).toEqual([`mirrored-photos/${month}/${sampleHash}`]);
    expect(result.r2Keys.filter((k) => k.startsWith(`engine-parts/${DAY}/upullitne/`))).toEqual([]);
    expect(legacyCalls).toEqual([]);
    expect(containerCalls).toEqual([]);
    expect(httpFetchUrls).toEqual([
      SEARCH_URL,
      AJAX_URL,
      AJAX_URL,
      AJAX_URL,
      AJAX_URL,
      AJAX_URL,
      signedYardSmartUrl,
    ]);
  }, 30_000);

  test("upullitne host runner resumes multi-page crawl and photo-mirror queue across chunks without refetching pages or triggering arrival alerts", async () => {
    const SEARCH_URL = "https://upullitne.com/search-inventory/";
    const AJAX_URL = "https://upullitne.com/wp-admin/admin-ajax.php";
    const MIRROR_ORIGIN = "https://junkyardindex.com";
    const MIRROR_TOKEN = "upullitne-resume-token";
    const NONCE = "0123456789abcdef";
    const SIG = "a".repeat(40);
    const PAGE_PARAM_KEY = "paged_yardconnect-global-1";
    const PAGE_SIZE = 24;
    const PHOTO_COUNT = ENGINE_LIMITS.maxPhotoMirrorsPerChunk + 2;
    const month = formatUtcMonth(NOW_MS);
    const donorR2 = makeMockDonorPhotoBucket();

    const photoBytesByUrl = new Map<string, Uint8Array>();
    const expectedHashByStock = new Map<string, string>();
    const signedUrlByIndex: string[] = [];

    for (let i = 0; i < PHOTO_COUNT; i += 1) {
      const blobPayload = Buffer.from(
        JSON.stringify({
          _rails: {
            message: `upullitne-resume-dm-${i}`,
            exp: "2027-01-01T00:00:00.000Z",
            pur: "blob_id",
          },
        }),
        "utf8",
      ).toString("base64");

      const variationPayload = Buffer.from(
        JSON.stringify({ _rails: { message: "thumb", exp: null, pur: "variation" } }),
        "utf8",
      ).toString("base64");

      const url = `https://api.yardsmartapp.com/rails/active_storage/representations/redirect/${blobPayload}--${SIG}/${variationPayload}--${SIG}/image.jpg`;
      const jpeg = makeSampleJpeg(1 + i);
      const stock = String(400000 + i).padStart(12, "0");
      signedUrlByIndex.push(url);
      photoBytesByUrl.set(url, jpeg);
      expectedHashByStock.set(stock, createHash("sha256").update(jpeg).digest("hex"));
    }

    const makes = [
      "Acura",
      "Audi",
      "BMW",
      "Buick",
      "Cadillac",
      "Chevrolet",
      "Chrysler",
      "Dodge",
      "Ford",
      "GMC",
      "Honda",
      "Hyundai",
      "Jeep",
      "Kia",
      "Nissan",
      "Toyota",
    ];

    const bootstrapHtml = `<!doctype html><html><head><script>var yardconnectPublic = ${JSON.stringify(
      {
        ajax_url: AJAX_URL,
        nonce: NONCE,
      },
    )};</script></head><body>
      <select name="location">
        <option value="">All Locations</option>
        <option value="Des Moines">Des Moines</option>
        <option value="Lincoln">Lincoln</option>
        <option value="North">Omaha North</option>
        <option value="South">Omaha South</option>
      </select>
      <select name="make">
        <option value="">Select Make</option>
        ${makes.map((m) => `<option value="${m}">${m}</option>`).join("")}
      </select>
    </body></html>`;

    const yardSpecs = [
      { param: "Lincoln", label: "Lincoln", code: "LINCOLN", count: 275, stockBase: 100000 },
      { param: "North", label: "Omaha North", code: "OMAHA NORTH", count: 225, stockBase: 200000 },
      { param: "South", label: "Omaha South", code: "OMAHA SOUTH", count: 275, stockBase: 300000 },
      {
        param: "Des Moines",
        label: "Des Moines",
        code: "DES MOINES",
        count: 205,
        stockBase: 400000,
      },
    ] as const;

    const makeYardAjaxHtml = (spec: (typeof yardSpecs)[number], pageNumber: number): string => {
      const rows: string[] = [];
      const cards: string[] = [];
      const sliceStart = (pageNumber - 1) * PAGE_SIZE;
      const sliceEnd = Math.min(spec.count, sliceStart + PAGE_SIZE);
      const maxPage = Math.ceil(spec.count / PAGE_SIZE);

      for (let i = 0; i < spec.count; i += 1) {
        const stock = String(spec.stockBase + i).padStart(12, "0");
        const photoUrl = spec.code === "DES MOINES" ? signedUrlByIndex[i] : undefined;
        // Row 60 (grid page 3) lacks data-stock-number in table, forcing grid page 3 fetch.
        const noImagePlaceholder = spec.code === "DES MOINES" && i === 60;
        const year = 2010 + (i % 10);
        const make = "Toyota";
        const model = "Camry";
        const rowName = `YARD ${200 + (i % 20)}`;

        const thumb = noImagePlaceholder
          ? `<span class="thumbnail-wrapper"><img class="yardconnect-no-image-placeholder" src="https://upullitne.com/wp-content/uploads/placeholder.webp" /></span>`
          : photoUrl !== undefined
            ? `<span class="thumbnail-wrapper"><svg class="vehicle-thumbnail-icon" data-stock-number="${stock}" data-full="${photoUrl}"></svg></span>`
            : `<span class="thumbnail-wrapper"><svg class="vehicle-thumbnail-icon" data-stock-number="${stock}"></svg></span>`;

        rows.push(
          `<tr><td class="thumbnail">${thumb}</td><td>${spec.label}</td><td>${make}</td><td>${model}</td><td>${year}</td><td>WHITE</td><td>Sedan</td><td>2.5L 4cyl</td><td>${rowName}</td><td>12/30/26</td></tr>`,
        );

        if (i >= sliceStart && i < sliceEnd) {
          cards.push(
            `<div class="yardconnect-vehicle-card"><div class="yardconnect-vehicle-card-img" data-stock-number="${stock}"></div><div class="yardconnect-vehicle-info"><h3 class="yardconnect-card-title">${year} ${make} ${model}</h3><p class="yardconnect-card-details"><strong>Location:</strong> ${spec.label}</p><p class="yardconnect-card-details"><strong>Yard Row:</strong> ${rowName}</p></div></div>`,
          );
        }
      }

      const paginationLinks =
        pageNumber === 1
          ? `<span aria-current="page" class="page-numbers current">1</span><a class="page-numbers" href="${SEARCH_URL}?${PAGE_PARAM_KEY}=2">2</a><a class="page-numbers" href="${SEARCH_URL}?${PAGE_PARAM_KEY}=${maxPage}">${maxPage}</a>`
          : `<a class="page-numbers" href="${SEARCH_URL}?${PAGE_PARAM_KEY}=1">1</a><span aria-current="page" class="page-numbers current">${pageNumber}</span><a class="page-numbers" href="${SEARCH_URL}?${PAGE_PARAM_KEY}=${maxPage}">${maxPage}</a>`;

      return `<div class="yardconnect-vehicles-wrapper"><div class="yardconnect-vehicles-table-view"><table class="yardconnect-vehicles-table"><thead><tr><th class="thumbnail">Image</th><th>Location</th><th>Make</th><th>Model</th><th>Year</th><th>Color</th><th>Body Style</th><th>Engine</th><th>Yard Row</th><th>Date Set</th></tr></thead><tbody>${rows.join("")}</tbody></table></div><div class="yardconnect-vehicles-grid-view"><div class="yardconnect-vehicles-grid">${cards.join("")}</div><div class="yardconnect-pagination">${paginationLinks}</div></div></div>`;
    };

    const specByParam = new Map<string, (typeof yardSpecs)[number]>(
      yardSpecs.map((spec) => [spec.param, spec]),
    );

    let pageFetchCount = 0;
    let photoDownloadCount = 0;
    const ajaxRequests: Array<{ readonly location: string; readonly page: number }> = [];

    const httpAdapter = createRemoteEngineFetchAdapter("http", (body) => {
      const req = Schema.decodeUnknownSync(EngineFetchPayloadJson)(body);
      const photoBytes = photoBytesByUrl.get(req.url);

      if (photoBytes !== undefined) {
        photoDownloadCount += 1;
        expect(req.allowCrossHostRedirect).toBe(true);
        expect(req.binaryBody).toBe(true);

        return Effect.succeed({
          status: 200,
          text: JSON.stringify({
            ok: true,
            status: 200,
            finalUrl: "https://cap-uploads-production.s3.amazonaws.com/photo.jpg",
            headers: { "content-type": "image/jpeg" },
            setCookies: [],
            body: Buffer.from(photoBytes).toString("base64"),
            bodyEncoding: "base64",
            bytes: photoBytes.byteLength,
          }),
        });
      }

      pageFetchCount += 1;

      if (req.url === SEARCH_URL) {
        return Effect.succeed({
          status: 200,
          text: JSON.stringify({
            ok: true,
            status: 200,
            finalUrl: SEARCH_URL,
            headers: { "content-type": "text/html; charset=utf-8" },
            setCookies: [],
            body: bootstrapHtml,
            bodyEncoding: "utf8",
            bytes: Buffer.byteLength(bootstrapHtml),
          }),
        });
      }

      const params = new URLSearchParams(req.body ?? "");
      const loc = params.get("location") ?? "";
      const page = Number.parseInt(params.get(PAGE_PARAM_KEY) ?? "1", 10);
      ajaxRequests.push({ location: loc, page });
      const spec = specByParam.get(loc);
      const html = spec ? makeYardAjaxHtml(spec, page) : "";

      return Effect.succeed({
        status: 200,
        text: JSON.stringify({
          ok: true,
          status: 200,
          finalUrl: AJAX_URL,
          headers: { "content-type": "text/html; charset=utf-8" },
          setCookies: [],
          body: html,
          bodyEncoding: "utf8",
          bytes: Buffer.byteLength(html),
        }),
      });
    });

    const photoMirror = createHostEnginePhotoMirror({
      mirrorUrl: MIRROR_ORIGIN,
      mirrorToken: MIRROR_TOKEN,
      appOrigin: MIRROR_ORIGIN,
      downloadTransport: httpAdapter,
      delayFn: async () => {},
      fetchImpl: async (input, init) => {
        const url = input instanceof URL ? input.href : input;
        const parsed = new URL(url);

        if (parsed.origin === MIRROR_ORIGIN && parsed.pathname.startsWith(storeMirroredPhotoPath)) {
          const headers = new Headers(init?.headers);

          if (headers.get("authorization") !== `Bearer ${MIRROR_TOKEN}`) {
            return new Response(null, { status: 404 });
          }

          const rawBody =
            init?.body instanceof Uint8Array ? new Uint8Array(init.body) : new Uint8Array(0);

          const webReq = new Request(url, {
            method: init?.method ?? "PUT",
            headers,
            body: rawBody,
          });

          const response = await Effect.runPromise(
            storeMirroredPhoto(parsed.pathname, donorR2.writer).pipe(
              Effect.provideService(
                HttpServerRequest.HttpServerRequest,
                HttpServerRequest.fromWeb(webReq),
              ),
            ),
          );

          return new Response(null, { status: response.status });
        }

        return new Response("not found", { status: 404 });
      },
    });

    const registered = getUnifiedEngineSource("upullitne");

    if (registered === null) throw new Error("Expected upullitne in unified engine registry.");

    const engineR2 = createMemoryR2Bucket();
    const progressStore = createProgressStore(engineR2.bucket);
    const db = PgliteClient.layer({});

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* setupSchema;
        const sql = yield* SqlClient.SqlClient;
        const dbLayer = Layer.succeed(SqlClient.SqlClient, sql);

        yield* sql`INSERT INTO inventory.yard_arrival_baseline(source, location_code, established_at)
          VALUES
            ('upullitne', 'DES MOINES', 0),
            ('upullitne', 'LINCOLN', 0),
            ('upullitne', 'OMAHA NORTH', 0),
            ('upullitne', 'OMAHA SOUTH', 0)`;
        yield* seedUpullitneCensusBaseline;

        const makeRunner = () =>
          createUnifiedEngineChunkRunner({
            registered,
            bucket: engineR2.bucket,
            transports: createEngineTransportRegistry({ httpAdapter }),
            photoMirror,
            loadPriorRun: () =>
              loadEnginePriorRunSnapshot("upullitne").pipe(
                Effect.provide(dbLayer),
                Effect.mapError((err) => ({ message: err.message, transient: err.transient })),
              ),
            now: () => NOW_MS,
            sleep: () => Effect.void,
          });

        // Chunk 1: crawls bootstrap + 4 yards + Des Moines grid page 3, mirrors the
        // first 50 photos (maxPhotoMirrorsPerChunk), hits the soft pass deadline, and
        // checkpoints the remaining 2 pending photos + staged parts in R2 with 0 failures.
        const chunk1 = yield* runSourceDailyIngestion({
          source: "upullitne",
          day: DAY,
          runId: "upullitne-photo-resume-1",
          runner: makeRunner(),
          saveCensus: publishSourceCensus,
          progressStore,
          deadlineMs: NOW_MS - 1,
        });

        expect(chunk1.status).toBe("held");

        if (chunk1.status === "held") {
          expect(chunk1.error).toBe(CHECKPOINT_RESUME_ERROR);
        }

        expect(pageFetchCount).toBe(6);
        expect(photoDownloadCount).toBe(ENGINE_LIMITS.maxPhotoMirrorsPerChunk);
        expect(donorR2.putCount()).toBe(ENGINE_LIMITS.maxPhotoMirrorsPerChunk);

        const checkpointAfterChunk1 = yield* progressStore.load(DAY, "upullitne");
        expect(checkpointAfterChunk1.status).toBe("found");
        expect(
          engineR2
            .keys()
            .some((k) => k.startsWith(`engine-parts/${DAY}/upullitne/upullitne-photo-resume-1/`)),
        ).toBe(true);

        const [dayAfterChunk1] = yield* listSourceDays(DAY);
        expect(dayAfterChunk1?.failedAttempts).toBe(0);

        // Advance past the 15s resume delay so Chunk 2 claims immediately.
        yield* sql`UPDATE inventory.ingestion_source_day
          SET last_started_at = last_started_at - 60000, last_completed_at = last_completed_at - 60000
          WHERE source = 'upullitne' AND day = ${DAY}::date`;

        // Chunk 2 (fresh runner instance simulating next Worker wake): resumes from
        // R2 checkpoint, mirrors the remaining 2 photos without refetching pages,
        // and publishes all 980 vehicles as yard_backfill.
        const chunk2 = yield* runSourceDailyIngestion({
          source: "upullitne",
          day: DAY,
          runId: "upullitne-photo-resume-2",
          runner: makeRunner(),
          saveCensus: publishSourceCensus,
          progressStore,
        });

        expect(chunk2.status).toBe("published");

        if (chunk2.status === "published") {
          expect(chunk2.accepted).toBe(980);
        }

        expect(pageFetchCount).toBe(6);
        expect(photoDownloadCount).toBe(PHOTO_COUNT);
        expect(donorR2.putCount()).toBe(PHOTO_COUNT);
        expect(ajaxRequests).toEqual([
          { location: "Lincoln", page: 1 },
          { location: "North", page: 1 },
          { location: "South", page: 1 },
          { location: "Des Moines", page: 1 },
          { location: "Des Moines", page: 3 },
        ]);

        const [counts] = yield* sql<{
          readonly total: number;
          readonly backfill: number;
          readonly arrivals: number;
          readonly mirrored: number;
          readonly leaked: number;
        }>`
          SELECT
            count(*)::int AS total,
            count(*) FILTER (WHERE first_sighting = 'yard_backfill')::int AS backfill,
            count(*) FILTER (WHERE first_sighting = 'arrival')::int AS arrivals,
            count(*) FILTER (WHERE image_url LIKE ${`${MIRROR_ORIGIN}/api/inventory-photos/m/${month}/%`})::int AS mirrored,
            count(*) FILTER (WHERE image_url LIKE '%yardsmartapp.com%')::int AS leaked
          FROM inventory.vehicle
          WHERE source = 'upullitne' AND missing_since_at IS NULL`;

        expect(counts).toEqual({
          total: 980,
          backfill: 980,
          arrivals: 0,
          mirrored: PHOTO_COUNT,
          leaked: 0,
        });

        const [searchCounts] = yield* sql<{ readonly alert_eligible: number }>`
          SELECT count(*) FILTER (WHERE alert_eligible)::int AS alert_eligible
          FROM search.vehicle
          WHERE source = 'upullitne'`;

        expect(searchCounts?.alert_eligible).toBe(0);

        const [lastMirroredRow] = yield* sql<{
          readonly stock_number: string;
          readonly image_url: string | null;
        }>`
          SELECT stock_number, image_url FROM inventory.vehicle
          WHERE source = 'upullitne' AND location_code = 'DES MOINES' AND stock_number = ${String(400000 + PHOTO_COUNT - 1).padStart(12, "0")}`;

        const expectedLastHash = expectedHashByStock.get(
          String(400000 + PHOTO_COUNT - 1).padStart(12, "0"),
        );

        expect(lastMirroredRow?.image_url).toBe(
          `${MIRROR_ORIGIN}/api/inventory-photos/m/${month}/${expectedLastHash}`,
        );

        const [page3Row] = yield* sql<{ readonly vin: string }>`
          SELECT vin FROM inventory.vehicle
          WHERE source = 'upullitne' AND location_code = 'DES MOINES' AND stock_number = '000000400060'`;

        expect(page3Row?.vin).toBe("~nv1:upullitne:DES%20MOINES:000000400060:g1");
        expect(
          engineR2.keys().filter((k) => k.startsWith(`engine-parts/${DAY}/upullitne/`)),
        ).toEqual([]);
      }).pipe(Effect.provide(db)),
    );
  }, 30_000);
});

describe("unified engine UTC midnight 1-day checkpoint carryover", () => {
  test("previously non-allowlisted unified-engine source (rustyhook) resumes yesterday's R2 engine checkpoint across UTC midnight without re-fetching page 1 and cleans up all carried-over engine-parts keys on publish", async () => {
    const dayStartMs = Date.parse(`${DAY}T00:00:00.000Z`);
    const yesterday = DAY;

    const today = Schema.decodeUnknownSync(IngestionDay)(
      new Date(dayStartMs + 86_400_000).toISOString().slice(0, 10),
    );

    const tomorrow = Schema.decodeUnknownSync(IngestionDay)(
      new Date(dayStartMs + 2 * 86_400_000).toISOString().slice(0, 10),
    );

    const yesterdayMs = dayStartMs + 23 * 3_600_000 + 50 * 60_000;
    const todayMs = dayStartMs + 86_400_000 + 5 * 60_000;
    const tomorrowMs = dayStartMs + 2 * 86_400_000 + 5 * 60_000;
    const yard = makeTestYard("rustyhook", "rh-midnight", "Rusty Hook Midnight Yard");

    interface MidnightRow {
      readonly vin: string;
      readonly year: number;
      readonly make: string;
      readonly model: string;
      readonly stock: string;
    }

    const MidnightPageJson = Schema.fromJsonString(
      Schema.Struct({
        rows: Schema.Array(
          Schema.Struct({
            vin: Schema.String,
            year: Schema.Int,
            make: Schema.String,
            model: Schema.String,
            stock: Schema.String,
          }),
        ),
      }),
    );

    const row1: MidnightRow = {
      vin: makeValidVin("1RHMID", 1),
      year: 2018,
      make: "Honda",
      model: "Accord",
      stock: "MID-001",
    };

    const row2: MidnightRow = {
      vin: makeValidVin("1RHMID", 2),
      year: 2019,
      make: "Toyota",
      model: "Camry",
      stock: "MID-002",
    };

    const pagesByUrl = new Map<string, string>([
      ["https://rustyhook.example/page-1", JSON.stringify({ rows: [row1] })],
      ["https://rustyhook.example/page-2", JSON.stringify({ rows: [row2] })],
    ]);

    const definition: SourceDefinition<MidnightRow> = {
      source: "rustyhook",
      yards: { kind: "static", yards: [yard.def] },
      site: {
        baseUrl: "https://rustyhook.example",
        platform: "test-midnight",
        transport: "http",
        limits: {
          spacingMs: documentedOverride(0, "Offline UTC midnight carryover test."),
          maxPagesPerChunk: documentedOverride(1, "Force 2-chunk crawl across UTC midnight."),
        },
      },
      start: () => ({
        pages: [
          {
            key: "page-1",
            kind: "listing",
            url: "https://rustyhook.example/page-1",
            expectedMime: "application/json",
            yardCode: yard.def.code,
          },
          {
            key: "page-2",
            kind: "listing",
            url: "https://rustyhook.example/page-2",
            expectedMime: "application/json",
            yardCode: yard.def.code,
          },
        ],
        initialState: undefined,
      }),
      read: (_page, body) => ({
        cars: Schema.decodeUnknownSync(MidnightPageJson)(body.body).rows.map((row) => ({
          yardCode: yard.def.code,
          identityKey: row.vin,
          row,
        })),
      }),
      toVehicle: (row, y) =>
        VehicleResult.accepted({
          source: "rustyhook",
          vin: row.vin,
          year: row.year,
          make: row.make,
          model: row.model,
          color: "Blue",
          stockNumber: row.stock,
          imageUrl: null,
          availableDate: yesterday,
          locationCode: y.code,
          locationName: y.name,
          locationCity: y.city,
          state: y.stateName,
          stateAbbr: y.state,
          lat: y.lat ?? 41.52,
          lng: y.lng ?? -88.05,
          section: null,
          row: "A1",
          space: null,
          detailsUrl: y.websiteUrl,
          partsUrl: null,
          pricesUrl: null,
          engine: null,
          trim: null,
          transmission: null,
        }),
    };

    const fetchedUrls: string[] = [];

    const adapter: TransportAdapter = {
      kind: "http",
      name: "midnight-http",
      send: (req) => {
        fetchedUrls.push(req.url);
        const body = pagesByUrl.get(req.url) ?? "";

        return Effect.succeed({
          status: 200,
          finalUrl: req.url,
          headers: { "content-type": "application/json" },
          body,
          bytes: Buffer.byteLength(body),
        });
      },
    };

    const db = PgliteClient.layer({});
    const r2 = createMemoryR2Bucket();

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        yield* setupSchema;
        yield* seedYardWithVehicles({
          yard: yard.census,
          vehicles: [
            makeTestVehicle("rustyhook", yard.census, row1.vin, 1, {
              year: row1.year,
              make: row1.make,
              model: row1.model,
            }),
            makeTestVehicle("rustyhook", yard.census, row2.vin, 2, {
              year: row2.year,
              make: row2.make,
              model: row2.model,
            }),
          ],
        });
        yield* seedSourceCensusBaseline({
          source: "rustyhook",
          runId: "seed-rustyhook-midnight",
          publishedAt: PRIOR_PUBLISHED_AT,
          accepted: 2,
          sha256: "a".repeat(64),
          yards: [{ code: yard.def.code, accepted: 2 }],
        });

        const sql = yield* SqlClient.SqlClient;
        const dbLayer = Layer.succeed(SqlClient.SqlClient, sql);
        const progressStore = createProgressStore(r2.bucket);
        const registered = registerEngineSource(definition);

        const makeRunner = (nowMs: number) =>
          createUnifiedEngineChunkRunner({
            registered,
            bucket: r2.bucket,
            transports: createEngineTransportRegistry({ httpAdapter: adapter }),
            maxCarryoverDays: 1,
            loadPriorRun: () =>
              loadEnginePriorRunSnapshot("rustyhook").pipe(Effect.provide(dbLayer)),
            now: () => nowMs,
            sleep: () => Effect.void,
          });

        // Tick 1 on yesterday (23:50Z): crawls page 1, saves checkpoint + engine-parts under yesterday.
        const clock1 = spyOn(Date, "now").mockReturnValue(yesterdayMs);

        let tick1: SourceRunOutcome;

        try {
          tick1 = yield* runSourceDailyIngestion({
            source: "rustyhook",
            day: yesterday,
            runId: "rh-midnight-y1",
            resumeDays: 1,
            deadlineMs: yesterdayMs,
            runner: makeRunner(yesterdayMs),
            progressStore,
          });
        } finally {
          clock1.mockRestore();
        }

        const keysAfterYesterday = r2.keys();

        // Tick 2 on today (00:05Z): carries over yesterday's engine checkpoint, fetches ONLY page 2, publishes both cars!
        const clock2 = spyOn(Date, "now").mockReturnValue(todayMs);

        let tick2: SourceRunOutcome;

        try {
          tick2 = yield* runSourceDailyIngestion({
            source: "rustyhook",
            day: today,
            runId: "rh-midnight-t1",
            resumeDays: 1,
            runner: makeRunner(todayMs),
            progressStore,
          });
        } finally {
          clock2.mockRestore();
        }

        const keysAfterPublish = r2.keys();

        // Tick 3 on tomorrow (00:05Z): starts completely fresh (no carried-over checkpoint left to reload).
        const urlsBeforeTomorrow = fetchedUrls.length;
        const clock3 = spyOn(Date, "now").mockReturnValue(tomorrowMs);

        let tick3: SourceRunOutcome;

        try {
          tick3 = yield* runSourceDailyIngestion({
            source: "rustyhook",
            day: tomorrow,
            runId: "rh-midnight-tm1",
            resumeDays: 1,
            runner: makeRunner(tomorrowMs),
            progressStore,
          });
        } finally {
          clock3.mockRestore();
        }

        return {
          tick1,
          keysAfterYesterday,
          tick2,
          keysAfterPublish,
          tick3,
          urlsBeforeTomorrow,
        };
      }).pipe(Effect.provide(db)),
    );

    expect(result.tick1).toMatchObject({ status: "held", error: CHECKPOINT_RESUME_ERROR });
    expect(
      result.keysAfterYesterday.some((k) =>
        k.startsWith(`engine-parts/${yesterday}/rustyhook/rh-midnight-y1/`),
      ),
    ).toBe(true);
    expect(result.keysAfterYesterday).toContain(`progress/v2/${yesterday}/rustyhook.json`);

    expect(result.tick2).toMatchObject({ status: "published", accepted: 2 });
    // Page 1 was NOT re-fetched on today! Only page 1 (yesterday) + page 2 (today).
    expect(fetchedUrls.slice(0, result.urlsBeforeTomorrow)).toEqual([
      "https://rustyhook.example/page-1",
      "https://rustyhook.example/page-2",
    ]);

    // Every single yesterday AND today progress/ and engine-parts/ key is cleaned up after publish!
    expect(result.keysAfterPublish).toEqual([]);

    // Tomorrow ran a clean fresh 2-page crawl without reloading any prior checkpoint.
    expect(result.tick3).toMatchObject({ status: "published", accepted: 2 });
    expect(fetchedUrls.slice(result.urlsBeforeTomorrow)).toEqual([
      "https://rustyhook.example/page-1",
      "https://rustyhook.example/page-2",
    ]);
  }, 30_000);

  test("corrupt carried-over unified-engine part cleans up yesterday's engine-parts scope before restarting cleanly on today", async () => {
    const dayStartMs = Date.parse(`${DAY}T00:00:00.000Z`);
    const yesterday = DAY;

    const today = Schema.decodeUnknownSync(IngestionDay)(
      new Date(dayStartMs + 86_400_000).toISOString().slice(0, 10),
    );

    const yesterdayMs = dayStartMs + 23 * 3_600_000 + 50 * 60_000;
    const todayMs = dayStartMs + 86_400_000 + 5 * 60_000;
    const yard = makeTestYard("rustyhook", "rh-corrupt-mid", "Rusty Hook Corrupt Midnight");

    interface CorruptRow {
      readonly vin: string;
      readonly year: number;
      readonly make: string;
      readonly model: string;
      readonly stock: string;
    }

    const CorruptPageJson = Schema.fromJsonString(
      Schema.Struct({
        rows: Schema.Array(
          Schema.Struct({
            vin: Schema.String,
            year: Schema.Int,
            make: Schema.String,
            model: Schema.String,
            stock: Schema.String,
          }),
        ),
      }),
    );

    const row1: CorruptRow = {
      vin: makeValidVin("1RHCOR", 1),
      year: 2018,
      make: "Honda",
      model: "Accord",
      stock: "COR-001",
    };

    const row2: CorruptRow = {
      vin: makeValidVin("1RHCOR", 2),
      year: 2019,
      make: "Toyota",
      model: "Camry",
      stock: "COR-002",
    };

    const pagesByUrl = new Map<string, string>([
      ["https://rustyhook.example/c-page-1", JSON.stringify({ rows: [row1] })],
      ["https://rustyhook.example/c-page-2", JSON.stringify({ rows: [row2] })],
    ]);

    const definition: SourceDefinition<CorruptRow> = {
      source: "rustyhook",
      yards: { kind: "static", yards: [yard.def] },
      site: {
        baseUrl: "https://rustyhook.example",
        platform: "test-corrupt-midnight",
        transport: "http",
        limits: {
          spacingMs: documentedOverride(0, "Offline corrupt carryover cleanup test."),
          maxPagesPerChunk: documentedOverride(1, "Force 2-chunk crawl."),
        },
      },
      start: () => ({
        pages: [
          {
            key: "c-page-1",
            kind: "listing",
            url: "https://rustyhook.example/c-page-1",
            expectedMime: "application/json",
            yardCode: yard.def.code,
          },
          {
            key: "c-page-2",
            kind: "listing",
            url: "https://rustyhook.example/c-page-2",
            expectedMime: "application/json",
            yardCode: yard.def.code,
          },
        ],
        initialState: undefined,
      }),
      read: (_page, body) => ({
        cars: Schema.decodeUnknownSync(CorruptPageJson)(body.body).rows.map((row) => ({
          yardCode: yard.def.code,
          identityKey: row.vin,
          row,
        })),
      }),
      toVehicle: (row, y) =>
        VehicleResult.accepted({
          source: "rustyhook",
          vin: row.vin,
          year: row.year,
          make: row.make,
          model: row.model,
          color: "Blue",
          stockNumber: row.stock,
          imageUrl: null,
          availableDate: yesterday,
          locationCode: y.code,
          locationName: y.name,
          locationCity: y.city,
          state: y.stateName,
          stateAbbr: y.state,
          lat: y.lat ?? 41.52,
          lng: y.lng ?? -88.05,
          section: null,
          row: "A1",
          space: null,
          detailsUrl: y.websiteUrl,
          partsUrl: null,
          pricesUrl: null,
          engine: null,
          trim: null,
          transmission: null,
        }),
    };

    const adapter: TransportAdapter = {
      kind: "http",
      name: "corrupt-midnight-http",
      send: (req) => {
        const body = pagesByUrl.get(req.url) ?? "";

        return Effect.succeed({
          status: 200,
          finalUrl: req.url,
          headers: { "content-type": "application/json" },
          body,
          bytes: Buffer.byteLength(body),
        });
      },
    };

    const r2 = createMemoryR2Bucket();
    const registered = registerEngineSource(definition);

    const makeRunner = (nowMs: number) =>
      createUnifiedEngineChunkRunner({
        registered,
        bucket: r2.bucket,
        transports: createEngineTransportRegistry({ httpAdapter: adapter }),
        maxCarryoverDays: 1,
        loadPriorRun: () =>
          Effect.succeed({
            priorCountsByYard: new Map(),
            priorVehiclesByYard: new Map(),
          }),
        now: () => nowMs,
        sleep: () => Effect.void,
      });

    // Chunk 1 on yesterday writes cursor + vehicle part under engine-parts/{yesterday}/rustyhook/rh-corrupt-y1/.
    const chunk1 = await Effect.runPromise(
      makeRunner(yesterdayMs).runChunk({
        source: "rustyhook",
        day: yesterday,
        runId: "rh-corrupt-y1",
      }),
    );

    expect(chunk1.status).toBe("paused");

    const yesterdayPrefix = `engine-parts/${yesterday}/rustyhook/rh-corrupt-y1/`;

    const yesterdayVehicleKey = r2
      .keys()
      .find((k) => k.startsWith(yesterdayPrefix) && k.includes("vehicles-"));

    expect(yesterdayVehicleKey).toBeDefined();

    if (yesterdayVehicleKey !== undefined) {
      r2.store.set(yesterdayVehicleKey, new Uint8Array([1, 2, 3]));
    }

    // Resuming on today hits the corrupt part, cleans up yesterday's engine-parts prefix via scope.day=priorEnvelope.day, and restarts on today!
    const chunk2 = await Effect.runPromise(
      makeRunner(todayMs).runChunk({
        source: "rustyhook",
        day: today,
        runId: "rh-corrupt-t1",
        cursor: chunk1.cursor,
      }),
    );

    expect(chunk2.status).toBe("paused");
    expect(chunk2.restart).toBe(true);
    expect(r2.keys().filter((k) => k.startsWith(yesterdayPrefix))).toEqual([]);
    expect(
      r2.keys().some((k) => k.startsWith(`engine-parts/${today}/rustyhook/rh-corrupt-t1/`)),
    ).toBe(true);
  }, 30_000);

  test("unified engine self-restart after 24h expiry propagates restart:true so census-driver resets crawlStartedAt and publishes the fresh crawl", async () => {
    const dayStartMs = Date.parse(`${DAY}T00:00:00.000Z`);
    const yesterday = DAY;

    const today = Schema.decodeUnknownSync(IngestionDay)(
      new Date(dayStartMs + 86_400_000).toISOString().slice(0, 10),
    );

    // Started yesterday 04:10Z -> resumed today 04:05Z (within 24h) -> crosses 24h mid-chunk at 04:11Z
    // -> engine checkLifetime() restarts fresh from page 1 and finishes at 04:12Z.
    const crawlStartMs = dayStartMs + 4 * 3_600_000 + 10 * 60_000;
    const resumeStartMs = dayStartMs + 86_400_000 + 4 * 3_600_000 + 5 * 60_000;
    const afterExpiryMs = dayStartMs + 86_400_000 + 4 * 3_600_000 + 11 * 60_000;
    const yard = makeTestYard("rustyhook", "rh-self-restart", "Rusty Hook Self Restart");

    interface SelfRestartRow {
      readonly vin: string;
      readonly year: number;
      readonly make: string;
      readonly model: string;
      readonly stock: string;
    }

    const SelfRestartPageJson = Schema.fromJsonString(
      Schema.Struct({
        rows: Schema.Array(
          Schema.Struct({
            vin: Schema.String,
            year: Schema.Int,
            make: Schema.String,
            model: Schema.String,
            stock: Schema.String,
          }),
        ),
      }),
    );

    const row1: SelfRestartRow = {
      vin: makeValidVin("1RHSRT", 1),
      year: 2018,
      make: "Honda",
      model: "Accord",
      stock: "SRT-001",
    };

    const row2: SelfRestartRow = {
      vin: makeValidVin("1RHSRT", 2),
      year: 2019,
      make: "Toyota",
      model: "Camry",
      stock: "SRT-002",
    };

    const pagesByUrl = new Map<string, string>([
      ["https://rustyhook.example/sr-page-1", JSON.stringify({ rows: [row1] })],
      ["https://rustyhook.example/sr-page-2", JSON.stringify({ rows: [row2] })],
    ]);

    const makeDefinition = (maxPagesPerChunk: number): SourceDefinition<SelfRestartRow> => ({
      source: "rustyhook",
      yards: { kind: "static", yards: [yard.def] },
      site: {
        baseUrl: "https://rustyhook.example",
        platform: "test-self-restart",
        transport: "http",
        limits: {
          spacingMs: documentedOverride(0, "Offline self-restart test."),
          maxPagesPerChunk: documentedOverride(maxPagesPerChunk, "Control chunk size."),
        },
      },
      start: () => ({
        pages: [
          {
            key: "sr-page-1",
            kind: "listing",
            url: "https://rustyhook.example/sr-page-1",
            expectedMime: "application/json",
            yardCode: yard.def.code,
          },
          {
            key: "sr-page-2",
            kind: "listing",
            url: "https://rustyhook.example/sr-page-2",
            expectedMime: "application/json",
            yardCode: yard.def.code,
          },
        ],
        initialState: undefined,
      }),
      read: (_page, body) => ({
        cars: Schema.decodeUnknownSync(SelfRestartPageJson)(body.body).rows.map((row) => ({
          yardCode: yard.def.code,
          identityKey: row.vin,
          row,
        })),
      }),
      toVehicle: (row, y) =>
        VehicleResult.accepted({
          source: "rustyhook",
          vin: row.vin,
          year: row.year,
          make: row.make,
          model: row.model,
          color: "Blue",
          stockNumber: row.stock,
          imageUrl: null,
          availableDate: yesterday,
          locationCode: y.code,
          locationName: y.name,
          locationCity: y.city,
          state: y.stateName,
          stateAbbr: y.state,
          lat: y.lat ?? 41.52,
          lng: y.lng ?? -88.05,
          section: null,
          row: "A1",
          space: null,
          detailsUrl: y.websiteUrl,
          partsUrl: null,
          pricesUrl: null,
          engine: null,
          trim: null,
          transmission: null,
        }),
    });

    const fetchedUrls: string[] = [];
    let currentClockMs = crawlStartMs;

    const adapter: TransportAdapter = {
      kind: "http",
      name: "self-restart-http",
      send: (req) => {
        fetchedUrls.push(req.url);
        const body = pagesByUrl.get(req.url) ?? "";

        return Effect.succeed({
          status: 200,
          finalUrl: req.url,
          headers: { "content-type": "application/json" },
          body,
          bytes: Buffer.byteLength(body),
        });
      },
    };

    const db = PgliteClient.layer({});
    const r2 = createMemoryR2Bucket();

    const clock = spyOn(Date, "now").mockImplementation(() => currentClockMs);

    try {
      const outcome = await Effect.runPromise(
        Effect.gen(function* () {
          yield* setupSchema;
          yield* seedYardWithVehicles({
            yard: yard.census,
            vehicles: [
              makeTestVehicle("rustyhook", yard.census, row1.vin, 1, {
                year: row1.year,
                make: row1.make,
                model: row1.model,
              }),
              makeTestVehicle("rustyhook", yard.census, row2.vin, 2, {
                year: row2.year,
                make: row2.make,
                model: row2.model,
              }),
            ],
          });
          yield* seedSourceCensusBaseline({
            source: "rustyhook",
            runId: "seed-rustyhook-self-restart",
            publishedAt: PRIOR_PUBLISHED_AT,
            accepted: 2,
            sha256: "a".repeat(64),
            yards: [{ code: yard.def.code, accepted: 2 }],
          });

          const sql = yield* SqlClient.SqlClient;
          const dbLayer = Layer.succeed(SqlClient.SqlClient, sql);
          const progressStore = createProgressStore(r2.bucket);

          // Yesterday 04:10Z: crawls page 1 and saves checkpoint.
          const yOut = yield* runSourceDailyIngestion({
            source: "rustyhook",
            day: yesterday,
            runId: "rh-sr-y1",
            resumeDays: 1,
            deadlineMs: crawlStartMs,
            progressStore,
            runner: createUnifiedEngineChunkRunner({
              registered: registerEngineSource(makeDefinition(1)),
              bucket: r2.bucket,
              transports: createEngineTransportRegistry({ httpAdapter: adapter }),
              maxCarryoverDays: 1,
              loadPriorRun: () =>
                loadEnginePriorRunSnapshot("rustyhook").pipe(Effect.provide(dbLayer)),
              now: () => currentClockMs,
              sleep: () => Effect.void,
            }),
          });

          expect(yOut).toMatchObject({ status: "held", error: CHECKPOINT_RESUME_ERROR });

          // Today 04:05Z: census-driver adopts yesterday's checkpoint (age 23h55m < 24h),
          // then the clock reaches 04:11Z inside the engine chunk so checkLifetime() triggers
          // restartedFromExpiry=true, restarts fresh from page 1, completes both pages, and
          // propagates restart:true so census-driver resets crawlStartedAt and publishes!
          currentClockMs = resumeStartMs;

          let advancedClock = false;

          const baseRunner = createUnifiedEngineChunkRunner({
            registered: registerEngineSource(makeDefinition(5)),
            bucket: r2.bucket,
            transports: createEngineTransportRegistry({ httpAdapter: adapter }),
            maxCarryoverDays: 1,
            loadPriorRun: () =>
              loadEnginePriorRunSnapshot("rustyhook").pipe(Effect.provide(dbLayer)),
            now: () => currentClockMs,
            sleep: () => Effect.void,
          });

          const tOut = yield* runSourceDailyIngestion({
            source: "rustyhook",
            day: today,
            runId: "rh-sr-t1",
            resumeDays: 1,
            progressStore,
            runner: {
              runChunk: (req) =>
                Effect.suspend(() => {
                  if (!advancedClock) {
                    advancedClock = true;
                    currentClockMs = afterExpiryMs;
                  }

                  return baseRunner.runChunk(req);
                }),
            },
          });

          return tOut;
        }).pipe(Effect.provide(db)),
      );

      expect(outcome).toMatchObject({ source: "rustyhook", status: "published", accepted: 2 });
      expect(fetchedUrls).toEqual([
        "https://rustyhook.example/sr-page-1",
        "https://rustyhook.example/sr-page-1",
        "https://rustyhook.example/sr-page-2",
      ]);
      expect(r2.keys()).toEqual([]);
    } finally {
      clock.mockRestore();
    }
  }, 30_000);

  test("runDuePass production wiring carries over yesterday's in-Worker unified engine checkpoint across UTC midnight without re-fetching completed pages", async () => {
    const dayStartMs = Date.parse(`${DAY}T00:00:00.000Z`);
    const yesterday = DAY;

    const today = Schema.decodeUnknownSync(IngestionDay)(
      new Date(dayStartMs + 86_400_000).toISOString().slice(0, 10),
    );

    const yesterdayMs = dayStartMs + 23 * 3_600_000 + 50 * 60_000;
    const todayMs = dayStartMs + 86_400_000 + 5 * 60_000;
    const alshnedOrigin = "https://alshnedauto.com";

    const alshnedFooter =
      "<footer>Alshned Auto Parts | 1231 Hayes Blvd suite b, Bristol, Pennsylvania 19007, United States | +1 267-818-9509</footer>";

    const alshnedYard: CensusYard = {
      source: "alshned",
      code: "bristol",
      name: "Alshned Auto Parts - Bristol",
      operator: "Alshned Auto Parts",
      address: "1231 Hayes Blvd suite b",
      city: "Bristol",
      state: "PA",
      postalCode: "19007",
      lat: 40.120438479353,
      lng: -74.856847323102,
      websiteUrl: alshnedOrigin,
      phone: "2678189509",
      email: null,
    };

    const vin = "1G4ZP5SS8HU100001";
    const handle = "donor-vehicle-2017-buick-lacrosse-black";
    const title = "Donor vehicle 2017 Buick LaCrosse Black";
    const detailUrl = `${alshnedOrigin}/products/${handle}`;
    const contactUrl = `${alshnedOrigin}/pages/contact`;
    const catalogUrl = `${alshnedOrigin}/collections/new-arrivals-1`;

    const makeDoc = (canonical: string, body: string) =>
      `<!doctype html><html><head><link rel="canonical" href="${canonical}"></head><body>${body}${alshnedFooter}</body></html>`;

    const contactHtml = makeDoc(
      contactUrl,
      "<main>1231 Hayes Blvd suite b, Bristol, Pennsylvania 19007, United States</main>",
    );

    const catalogHtml = makeDoc(
      catalogUrl,
      `<span id="ProductCount">1 products</span><span id="ProductCountDesktop">1 products</span><ul id="product-grid"><li class="grid__item"><a href="/products/${handle}">img</a><h3>${title}</h3><a href="/products/${handle}"><h3>${title}</h3></a><div class="caption-with-letter-spacing">Buick</div></li></ul>`,
    );

    const detailJsonLd = JSON.stringify({
      "@type": "Product",
      name: "Donor vehicle 2017 Buick LaCrosse Black",
      url: detailUrl,
      description: `VIN: ${vin}\nExterior Color: Black`,
      brand: { name: "Buick" },
      image: [`${alshnedOrigin}/cdn/shop/files/${handle}.jpg?v=12345`],
      offers: [
        {
          availability: "https://schema.org/InStock",
          url: `${detailUrl}?variant=1`,
          sku: "AL-1001",
        },
      ],
    });

    const detailHtml = makeDoc(
      detailUrl,
      `<script type="application/ld+json">${detailJsonLd}</script><div class="product__description"><h2>Donor vehicle 2017 Buick LaCrosse Black</h2>\n<p>VIN: ${vin}<br>Exterior Color: Black<br>Engine: 3.6L V6<br>Transmission: Automatic</p></div>`,
    );

    const db = PgliteClient.layer({});
    const r2 = createMemoryR2Bucket();

    const configLayer = ConfigProvider.layer(
      ConfigProvider.fromUnknown({
        INGESTION_CONTAINER_SECRET: "test-secret",
        INGESTION_ENABLED_SOURCES: "alshned",
      }),
    );

    const yesterdayUrls: string[] = [];
    const todayUrls: string[] = [];
    let phase: "yesterday" | "today" = "yesterday";
    let currentNowMs = yesterdayMs;

    const clock = spyOn(Date, "now").mockImplementation(() => currentNowMs);

    try {
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          yield* setupSchema;
          yield* seedYardWithVehicles({
            yard: alshnedYard,
            vehicles: [
              makeTestVehicle("alshned", alshnedYard, vin, 1, {
                year: 2017,
                make: "Buick",
                model: "LaCrosse Black",
              }),
            ],
          });
          yield* seedSourceCensusBaseline({
            source: "alshned",
            runId: "seed-alshned-midnight",
            publishedAt: PRIOR_PUBLISHED_AT,
            accepted: 1,
            sha256: "a".repeat(64),
            yards: [{ code: "bristol", accepted: 1 }],
          });

          const sql = yield* SqlClient.SqlClient;
          const dbLayer = Layer.succeed(SqlClient.SqlClient, sql);

          const invokePass = (day: typeof IngestionDay.Type) =>
            runDuePass(
              { day, requestedSources: ["alshned"], republish: false },
              dbLayer,
              () => Effect.succeed({ status: 500, text: "unexpected legacy http" }),
              () => Effect.succeed({ status: 500, text: "unexpected legacy container" }),
              () => Effect.void,
              () => Effect.void,
              () => Effect.void,
              () => Effect.succeed(true),
              () => Effect.succeed({ status: "missing" as const }),
              (source) => createSourceProgressStore(r2.bucket, source),
              {
                load: () => Effect.succeed({ status: "missing" as const }),
                save: () => Effect.void,
              },
              {
                load: () => Effect.succeed({ status: "missing" as const }),
                merge: () => Effect.void,
                reserve: () => Effect.void,
              },
              { load: () => Effect.succeed([]), merge: () => Effect.void },
              {
                load: () => Effect.succeed({ status: "missing" as const }),
                merge: () => Effect.void,
              },
              { load: () => Effect.succeed({}), save: () => Effect.void },
              () => Effect.succeed({}),
              () => Effect.void,
              () => Effect.succeed(false),
              {
                saveCensus: publishSourceCensus,
                engineBucket: r2.bucket,
                engineSleep: () => Effect.void,
                callHttpWorkerEngineFetch: (body) => {
                  const req = Schema.decodeUnknownSync(EngineFetchPayloadJson)(body);

                  if (phase === "yesterday") yesterdayUrls.push(req.url);
                  else todayUrls.push(req.url);

                  if (phase === "yesterday" && req.url === detailUrl) {
                    return Effect.succeed({
                      status: 200,
                      text: JSON.stringify({
                        ok: true,
                        status: 429,
                        finalUrl: req.url,
                        headers: { "retry-after": "120", "content-type": "text/plain" },
                        setCookies: [],
                        body: "Too Many Requests",
                        bodyEncoding: "utf8",
                        bytes: 17,
                      }),
                    });
                  }

                  const html =
                    req.url === contactUrl
                      ? contactHtml
                      : req.url === catalogUrl
                        ? catalogHtml
                        : detailHtml;

                  return Effect.succeed({
                    status: 200,
                    text: JSON.stringify({
                      ok: true,
                      status: 200,
                      finalUrl: req.url,
                      headers: { "content-type": "text/html; charset=utf-8" },
                      setCookies: [],
                      body: html,
                      bodyEncoding: "utf8",
                      bytes: Buffer.byteLength(html),
                    }),
                  });
                },
              },
            );

          // Pass 1 on yesterday (23:50Z): reads contact + catalog, hits 429 on detail -> saves checkpoint under yesterday.
          const pass1 = yield* invokePass(yesterday);
          const keysAfterPass1 = r2.keys();

          // Pass 2 on today (00:05Z): production runDuePass must wire resumeDays + maxCarryoverDays,
          // adopt yesterday's checkpoint, fetch ONLY detailUrl (never re-fetching contact/catalog), and publish!
          phase = "today";
          currentNowMs = todayMs;
          const pass2 = yield* invokePass(today);
          const keysAfterPass2 = r2.keys();

          return { pass1, keysAfterPass1, pass2, keysAfterPass2 };
        }).pipe(Effect.provide(Layer.mergeAll(db, configLayer))),
      );

      expect(result.pass1.outcomes.find((o) => o.source === "alshned")?.status).toBe("held");
      expect(result.keysAfterPass1).toContain(`progress/v2/${yesterday}/alshned.json`);
      expect(
        result.keysAfterPass1.some((k) => k.startsWith(`engine-parts/${yesterday}/alshned/`)),
      ).toBe(true);
      expect(yesterdayUrls).toEqual([contactUrl, catalogUrl, detailUrl]);

      expect(result.pass2.outcomes.find((o) => o.source === "alshned")).toMatchObject({
        source: "alshned",
        status: "published",
        accepted: 1,
      });
      // Proves ingestion-worker.ts wired BOTH resumeDays and maxCarryoverDays: contact & catalog were NOT re-fetched!
      expect(todayUrls).toEqual([detailUrl]);
      expect(result.keysAfterPass2).toEqual([]);
    } finally {
      clock.mockRestore();
    }
  }, 30_000);
});
