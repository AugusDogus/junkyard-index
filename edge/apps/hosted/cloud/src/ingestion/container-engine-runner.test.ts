import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PgliteClient } from "@effect/sql-pglite";
import {
  documentedOverride,
  VehicleResult,
  type SourceDefinition,
  type YardDefinition,
} from "@junkyard-index/crawlers/engine/public";
import type { FetchLike } from "@junkyard-index/crawlers/engine/transport";
import { addPackedSearchCards } from "@junkyard-index/search/packed-card";
import { createYardPoints } from "@junkyard-index/search/yard-point";
import { describe, expect, spyOn, test } from "bun:test";
import { ConfigProvider, Effect, Layer, Predicate, Result, Schema, Stream } from "effect";
import { SqlClient } from "effect/sql";
import { createAcceptedCensusBaseline } from "../migrations/accepted-census-baseline.ts";
import { createCrawlerPublication } from "../migrations/crawler-publication.ts";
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
import { createSearchVisibility } from "../migrations/search-visibility.ts";
import { createSourceCensus } from "../migrations/source-census.ts";
import { createSourcePause } from "../migrations/source-pause.ts";
import { createVehicleObservation } from "../migrations/vehicle-observation.ts";
import { verifyFromYardPoints } from "../migrations/verify-from-yard-points.ts";
import { addYardLastSeenAt } from "../migrations/yard-last-seen-at.ts";
import { createYardPageContexts } from "../migrations/yard-page-context.ts";
import { seedSourceCensusBaseline } from "../publication/baseline.ts";
import type { CensusVehicle, CensusYard } from "../publication/contracts.ts";
import { reconcileYardInventory } from "../publication/reconcile-yard.ts";
import { publishSourceCensus } from "../publication/source.ts";
import { buildEngineContainerRunner } from "../../scripts/build-engine-container-runner.ts";
import { createSourceProgressStore, runDuePass } from "../ingestion-worker.ts";
import type { StreamingAutonomousBucket } from "./autonomous-do.ts";
import {
  clearContainerPriorRunCache,
  CONTAINER_ENGINE_SUPPORTED_SOURCES,
  createBunProxyTransportAdapter,
  executeContainerEngineChunk,
} from "./container-engine-runner.ts";
import { IngestionDay, type ChunkResponse } from "./contracts.ts";
import { registerEngineSource } from "./engine-host-helpers.ts";
import {
  extractRawPathname,
  handleEnginePartsProxyRequest,
  MAX_ENGINE_PART_UPLOAD_BYTES,
  parseEnginePartsProxyPath,
} from "./engine-parts-proxy.ts";
import { enginePriorSnapshotR2Key, streamEnginePriorRunSnapshotToR2 } from "./engine-prior-run.ts";
import {
  isUnifiedEngineContainerLiveSource,
  UNIFIED_ENGINE_CONTAINER_LIVE_SOURCES,
} from "./engine-runner.ts";
import type { HandoffBucket } from "./handoff-store.ts";
import { useIngestionTestClock } from "./ingestion-clock-test-fixtures.ts";

const NOW_MS = useIngestionTestClock();
const DAY = Schema.decodeUnknownSync(IngestionDay)(new Date(NOW_MS).toISOString().slice(0, 10));
const PRIOR_PUBLISHED_AT = NOW_MS - 36 * 60 * 60 * 1000;

interface MemoryCombinedBucket {
  readonly handoff: HandoffBucket;
  readonly streaming: StreamingAutonomousBucket;
  readonly objects: Map<string, { readonly bytes: Uint8Array; readonly contentType: string }>;
  readonly keys: () => string[];
}

function createMemoryCombinedBucket(): MemoryCombinedBucket {
  const objects = new Map<string, { readonly bytes: Uint8Array; readonly contentType: string }>();

  const handoff: HandoffBucket = {
    put: (key, value, opts) =>
      Effect.sync(() => {
        const bytes = Predicate.isString(value)
          ? new TextEncoder().encode(value)
          : new Uint8Array(value);

        objects.set(key, {
          bytes,
          contentType: opts?.httpMetadata?.contentType ?? "application/octet-stream",
        });
      }),
    get: (key) =>
      Effect.sync(() => {
        const entry = objects.get(key);

        if (entry === undefined) return null;

        const copy = new Uint8Array(entry.bytes);

        return {
          text: () => Effect.succeed(new TextDecoder().decode(copy)),
          arrayBuffer: () =>
            Effect.succeed(copy.buffer.slice(copy.byteOffset, copy.byteOffset + copy.byteLength)),
        };
      }),
    delete: (keys) =>
      Effect.sync(() => {
        const list = Predicate.isString(keys) ? [keys] : keys;

        for (const k of list) objects.delete(k);
      }),
    list: (options) =>
      Effect.sync(() => {
        const prefix = options?.prefix ?? "";

        const matched = [...objects.keys()]
          .filter((k) => k.startsWith(prefix))
          .sort()
          .map((key) => ({ key }));

        return { objects: matched, truncated: false };
      }),
  };

  const streaming: StreamingAutonomousBucket = {
    put: (key, stream, opts) =>
      Stream.runCollect(stream).pipe(
        Effect.map((chunks) => {
          const arrays = [...chunks];
          const total = arrays.reduce((sum, c) => sum + c.byteLength, 0);
          const merged = new Uint8Array(total);
          let offset = 0;

          for (const chunk of arrays) {
            merged.set(chunk, offset);
            offset += chunk.byteLength;
          }

          objects.set(key, {
            bytes: merged,
            contentType: opts.httpMetadata?.contentType ?? "application/octet-stream",
          });
        }),
      ),
    get: (key) =>
      Effect.sync(() => {
        const entry = objects.get(key);

        if (entry === undefined) return null;

        const copy = new Uint8Array(entry.bytes);

        return {
          body: Stream.make(copy),
          text: () => Effect.succeed(new TextDecoder().decode(copy)),
          httpMetadata: { contentType: entry.contentType },
        };
      }),
    delete: (key) =>
      Effect.sync(() => {
        objects.delete(key);
      }),
  };

  return {
    handoff,
    streaming,
    objects,
    keys: () => [...objects.keys()].sort(),
  };
}

function makeWorkerProxyFetch(options: {
  readonly secret: string;
  readonly bucket: StreamingAutonomousBucket;
  readonly recordingUploads: Array<{ readonly key: string; readonly bytes: number }>;
  readonly failRecordingUpload?: boolean;
  readonly priorGets: string[];
}): FetchLike {
  return async (input, init) => {
    const rawUrl = input instanceof URL ? input.href : input;
    const rawPathname = extractRawPathname(rawUrl);
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    const authHeader = headers.get("authorization");
    const authorized = authHeader === `Bearer ${options.secret}`;

    if (rawPathname.startsWith("/internal/recordings/")) {
      if (!authorized) return new Response(null, { status: 401 });

      if (options.failRecordingUpload) {
        return new Response(JSON.stringify({ error: "R2 recording upload failed" }), {
          status: 500,
        });
      }

      const key = rawPathname.slice("/internal/recordings/".length);

      const bodyBytes =
        init?.body instanceof Uint8Array
          ? init.body
          : Predicate.isString(init?.body)
            ? new TextEncoder().encode(init.body)
            : new Uint8Array(0);

      options.recordingUploads.push({ key, bytes: bodyBytes.byteLength });

      return new Response(null, { status: 204 });
    }

    if (rawPathname.startsWith("/internal/engine-parts/")) {
      if (method === "GET" && rawPathname.endsWith("/prior-snapshot.json.gz")) {
        options.priorGets.push(rawPathname);
      }

      const bodyBytes =
        init?.body instanceof Uint8Array
          ? init.body
          : Predicate.isString(init?.body)
            ? new TextEncoder().encode(init.body)
            : new Uint8Array(0);

      const op = method === "PUT" || method === "DELETE" ? method : "GET";

      const result = await Effect.runPromise(
        handleEnginePartsProxyRequest({
          authorized,
          method: op,
          rawPathname,
          contentLengthHeader: headers.get("content-length") ?? undefined,
          contentTypeHeader: headers.get("content-type") ?? undefined,
          stream: Stream.make(bodyBytes),
          bucket: options.bucket,
        }),
      );

      if (result.status === 200) {
        const chunks = await Effect.runPromise(Stream.runCollect(result.body));
        const arrays = [...chunks];
        const total = arrays.reduce((sum, c) => sum + c.byteLength, 0);
        const merged = new Uint8Array(total);
        let offset = 0;

        for (const chunk of arrays) {
          merged.set(chunk, offset);
          offset += chunk.byteLength;
        }

        return new Response(merged, {
          status: 200,
          headers: { "content-type": result.contentType },
        });
      }

      return "body" in result
        ? Response.json(result.body, { status: result.status })
        : new Response(null, { status: result.status });
    }

    return new Response(null, { status: 404 });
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

const TEST_YARD_DEF: YardDefinition = {
  code: "row52-alpha",
  name: "Row52 Alpha",
  operator: "Row52",
  address: "100 Main St",
  city: "Oakland",
  state: "CA",
  stateName: "California",
  postalCode: "94601",
  lat: 37.8,
  lng: -122.2,
  websiteUrl: "https://row52.test/alpha",
  phone: null,
  email: null,
  service: { kind: "self_service" },
  initialMinimumCount: 1,
};

const TEST_CENSUS_YARD: CensusYard = {
  source: "row52",
  code: TEST_YARD_DEF.code,
  name: TEST_YARD_DEF.name,
  operator: TEST_YARD_DEF.operator,
  address: TEST_YARD_DEF.address,
  city: TEST_YARD_DEF.city,
  state: TEST_YARD_DEF.state,
  postalCode: TEST_YARD_DEF.postalCode,
  lat: TEST_YARD_DEF.lat,
  lng: TEST_YARD_DEF.lng,
  websiteUrl: TEST_YARD_DEF.websiteUrl,
  phone: TEST_YARD_DEF.phone,
  email: TEST_YARD_DEF.email,
};

interface SyntheticRow {
  readonly vin: string;
  readonly year: number;
  readonly make: string;
  readonly model: string;
}

const SyntheticPageJson = Schema.fromJsonString(
  Schema.Struct({
    rows: Schema.Array(
      Schema.Struct({
        vin: Schema.String,
        year: Schema.Int,
        make: Schema.String,
        model: Schema.String,
      }),
    ),
  }),
);

function makeSyntheticRow52Definition(
  maxPagesPerChunk = 10,
): SourceDefinition<SyntheticRow, undefined> {
  return {
    source: "row52",
    yards: { kind: "static", yards: [TEST_YARD_DEF] },
    site: {
      baseUrl: "https://row52.test",
      platform: "test-row52",
      transport: "http",
      limits: {
        spacingMs: documentedOverride(0, "Test fixture uses zero spacing."),
        maxPagesPerChunk: documentedOverride(
          maxPagesPerChunk,
          "Test fixture controls chunk boundary.",
        ),
      },
    },
    start: () => ({
      pages: [
        {
          key: "page-1",
          kind: "listing",
          url: "https://row52.test/api/page-1",
          expectedMime: "application/json",
          yardCode: TEST_YARD_DEF.code,
        },
        {
          key: "page-2",
          kind: "listing",
          url: "https://row52.test/api/page-2",
          expectedMime: "application/json",
          yardCode: TEST_YARD_DEF.code,
        },
      ],
      initialState: undefined,
    }),
    read: (_page, body) => {
      const payload = Schema.decodeUnknownSync(SyntheticPageJson)(body.body);

      return {
        cars: payload.rows.map((row) => ({
          yardCode: TEST_YARD_DEF.code,
          identityKey: row.vin,
          row,
        })),
      };
    },
    toVehicle: (row, yard) =>
      VehicleResult.accepted({
        source: "row52",
        vin: row.vin,
        year: row.year,
        make: row.make,
        model: row.model,
        sourceMake: row.make.toUpperCase(),
        sourceModel: row.model.toUpperCase(),
        color: "Blue",
        stockNumber: `STK-${row.vin.slice(-4)}`,
        imageUrl: null,
        availableDate: DAY,
        locationCode: yard.code,
        locationName: yard.name,
        locationCity: yard.city,
        state: yard.stateName,
        stateAbbr: yard.state,
        lat: yard.lat ?? 37.8,
        lng: yard.lng ?? -122.2,
        section: null,
        row: "12",
        space: null,
        detailsUrl: `https://row52.test/v/${row.vin}`,
        partsUrl: null,
        pricesUrl: null,
        engine: null,
        trim: null,
        transmission: null,
      }),
  };
}

describe("container unified engine allowlists and registry", () => {
  test("UNIFIED_ENGINE_CONTAINER_LIVE_SOURCES stays empty", () => {
    expect(UNIFIED_ENGINE_CONTAINER_LIVE_SOURCES).toEqual([]);
    expect(isUnifiedEngineContainerLiveSource("row52")).toBe(false);
    expect(isUnifiedEngineContainerLiveSource("pyp")).toBe(false);
    expect(CONTAINER_ENGINE_SUPPORTED_SOURCES).toEqual([
      "autorecycler",
      "pullapart",
      "row52",
      "hollanderstores",
      "pyp",
    ]);
  });
});

describe("/internal/engine-parts/:key R2 proxy", () => {
  test("enforces auth, rejects keys outside engine-parts/ and traversal attempts, and round-trips GET/PUT/DELETE", async () => {
    const { streaming } = createMemoryCombinedBucket();
    const validPath = "/internal/engine-parts/engine-parts/2026-12-30/row52/r1/part-1.json.gz";
    const payload = new TextEncoder().encode("gzip-bytes-sample");

    // Unauthenticated rejected with 401.
    const unauth = await Effect.runPromise(
      handleEnginePartsProxyRequest({
        authorized: false,
        method: "GET",
        rawPathname: validPath,
        contentLengthHeader: undefined,
        contentTypeHeader: undefined,
        stream: Stream.empty,
        bucket: streaming,
      }),
    );

    expect(unauth.status).toBe(401);

    // Keys outside engine-parts/ and traversal attempts rejected with 403.
    const rejectedPaths = [
      "/internal/engine-parts/progress/v2/2026-12-30/row52.json",
      "/internal/engine-parts/v1/2026-12-30/row52.json",
      "/internal/engine-parts/engine-parts/",
      "/internal/engine-parts/engine-parts/../progress/v2/2026-12-30/row52.json",
      "/internal/engine-parts/engine-parts/2026-12-30/row52/r1/../other.json.gz",
      "/internal/engine-parts/engine-parts/2026-12-30/%2e%2e/secret.json",
      "/internal/engine-parts/engine-parts/2026-12-30/%2fsecret.json",
      "/internal/engine-parts/engine-parts/2026-12-30\\secret.json",
    ];

    for (const badPath of rejectedPaths) {
      expect(parseEnginePartsProxyPath(badPath)).toBeNull();

      const res = await Effect.runPromise(
        handleEnginePartsProxyRequest({
          authorized: true,
          method: "GET",
          rawPathname: badPath,
          contentLengthHeader: undefined,
          contentTypeHeader: undefined,
          stream: Stream.empty,
          bucket: streaming,
        }),
      );

      expect(res.status).toBe(403);
    }

    // extractRawPathname preserves raw dot-segments before URL normalization.
    expect(
      extractRawPathname("https://worker.test/internal/engine-parts/engine-parts/a/../b?foo=1#bar"),
    ).toBe("/internal/engine-parts/engine-parts/a/../b");

    // PUT validation: missing Content-Length -> 411, invalid -> 400, oversized -> 413.
    const missingLen = await Effect.runPromise(
      handleEnginePartsProxyRequest({
        authorized: true,
        method: "PUT",
        rawPathname: validPath,
        contentLengthHeader: undefined,
        contentTypeHeader: "application/gzip",
        stream: Stream.make(payload),
        bucket: streaming,
      }),
    );

    expect(missingLen.status).toBe(411);

    const invalidLen = await Effect.runPromise(
      handleEnginePartsProxyRequest({
        authorized: true,
        method: "PUT",
        rawPathname: validPath,
        contentLengthHeader: "0",
        contentTypeHeader: "application/gzip",
        stream: Stream.make(payload),
        bucket: streaming,
      }),
    );

    expect(invalidLen.status).toBe(400);

    const oversized = await Effect.runPromise(
      handleEnginePartsProxyRequest({
        authorized: true,
        method: "PUT",
        rawPathname: validPath,
        contentLengthHeader: String(MAX_ENGINE_PART_UPLOAD_BYTES + 1),
        contentTypeHeader: "application/gzip",
        stream: Stream.make(payload),
        bucket: streaming,
      }),
    );

    expect(oversized.status).toBe(413);

    // PUT -> 204, GET -> 200 with exact bytes, DELETE -> 204, GET -> 404.
    const putOk = await Effect.runPromise(
      handleEnginePartsProxyRequest({
        authorized: true,
        method: "PUT",
        rawPathname: validPath,
        contentLengthHeader: String(payload.byteLength),
        contentTypeHeader: "application/gzip",
        stream: Stream.make(payload),
        bucket: streaming,
      }),
    );

    expect(putOk.status).toBe(204);

    const getOk = await Effect.runPromise(
      handleEnginePartsProxyRequest({
        authorized: true,
        method: "GET",
        rawPathname: validPath,
        contentLengthHeader: undefined,
        contentTypeHeader: undefined,
        stream: Stream.empty,
        bucket: streaming,
      }),
    );

    expect(getOk.status).toBe(200);

    if (getOk.status === 200) {
      expect(getOk.contentType).toBe("application/gzip");
      const chunks = await Effect.runPromise(Stream.runCollect(getOk.body));
      expect(new TextDecoder().decode([...chunks][0])).toBe("gzip-bytes-sample");
    }

    const delOk = await Effect.runPromise(
      handleEnginePartsProxyRequest({
        authorized: true,
        method: "DELETE",
        rawPathname: validPath,
        contentLengthHeader: undefined,
        contentTypeHeader: undefined,
        stream: Stream.empty,
        bucket: streaming,
      }),
    );

    expect(delOk.status).toBe(204);

    const getMissing = await Effect.runPromise(
      handleEnginePartsProxyRequest({
        authorized: true,
        method: "GET",
        rawPathname: validPath,
        contentLengthHeader: undefined,
        contentTypeHeader: undefined,
        stream: Stream.empty,
        bucket: streaming,
      }),
    );

    expect(getMissing.status).toBe(404);
  });
});

describe("executeContainerEngineChunk end-to-end", () => {
  test("hydrates priorRun via one GET + gunzipSync, caches across chunks, stores parts via Worker proxy, and flushes recordings non-fatally", async () => {
    clearContainerPriorRunCache();
    const db = PgliteClient.layer({});
    const combined = createMemoryCombinedBucket();
    const runId = "cf-row52-e2e-1";

    const priorSnapshotKey = enginePriorSnapshotR2Key({
      day: DAY,
      source: "row52",
      runId,
    });

    // Seed prior inventory in PGlite and stream prior-snapshot.json.gz to R2.
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* createInventory;
        const sql = yield* SqlClient.SqlClient;

        yield* sql`INSERT INTO inventory.yard(source, code, name, operator, address, city, state, postal_code, lat, lng, website_url, phone, email, updated_at)
          VALUES ('row52', 'row52-alpha', 'Row52 Alpha', 'Row52', '100 Main St', 'Oakland', 'CA', '94601', 37.8, -122.2, 'https://row52.test/alpha', NULL, NULL, ${PRIOR_PUBLISHED_AT})`;

        yield* sql`INSERT INTO inventory.vehicle(
            vin, source, year, make, model, source_make, source_model, color, stock_number,
            image_url, available_date, location_code, location_name, location_city, state, state_abbr,
            lat, lng, first_seen_at, last_seen_at, missing_since_at, missing_run_count
          ) VALUES
            ('1FAHP2J89EG000001', 'row52', 2014, 'Ford', 'Focus', 'FORD', 'FOCUS', 'Blue', 'STK-0001',
             NULL, '2026-12-28', 'row52-alpha', 'Row52 Alpha', 'Oakland', 'California', 'CA', 37.8, -122.2,
             ${PRIOR_PUBLISHED_AT}, ${PRIOR_PUBLISHED_AT}, NULL, 0),
            ('1FAHP2J89EG000002', 'row52', 2015, 'Ford', 'Fusion', 'FORD', 'FUSION', 'Red', 'STK-0002',
             NULL, '2026-12-28', 'row52-alpha', 'Row52 Alpha', 'Oakland', 'California', 'CA', 37.8, -122.2,
             ${PRIOR_PUBLISHED_AT}, ${PRIOR_PUBLISHED_AT}, NULL, 0)`;

        yield* streamEnginePriorRunSnapshotToR2("row52", combined.handoff, priorSnapshotKey);
      }).pipe(Effect.provide(db)),
    );

    const recordingUploads: Array<{ readonly key: string; readonly bytes: number }> = [];
    const priorGets: string[] = [];

    const workerFetch = makeWorkerProxyFetch({
      secret: "container-secret",
      bucket: combined.streaming,
      recordingUploads,
      priorGets,
    });

    const upstreamFetch: FetchLike = async (input) => {
      const url = input instanceof URL ? input.href : input;

      if (url === "https://row52.test/api/page-1") {
        return new Response(
          JSON.stringify({
            rows: [{ vin: "1FAHP2J89EG000001", year: 2014, make: "Ford", model: "Focus" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      if (url === "https://row52.test/api/page-2") {
        return new Response(
          JSON.stringify({
            rows: [{ vin: "1FAHP2J89EG000002", year: 2015, make: "Ford", model: "Fusion" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      return new Response("not found", { status: 404 });
    };

    const syntheticRegistered = registerEngineSource(makeSyntheticRow52Definition(1));

    // Chunk 1: processes page 1 (paused), hydrates priorRun via 1 GET, flushes chunk-0001.rec.
    const firstResult = await executeContainerEngineChunk(
      {
        source: "row52",
        day: DAY,
        runId,
        priorSnapshotKey,
        workerUrl: "https://worker.test",
        recording: { enabled: true, chunkSeq: 1 },
      },
      {
        secret: "container-secret",
        fetchImpl: upstreamFetch,
        workerFetchImpl: workerFetch,
        registeredOverride: syntheticRegistered,
      },
    );

    expect(firstResult.ok).toBe(true);

    if (!firstResult.ok) throw new Error(firstResult.error);

    expect(firstResult.response.status).toBe("paused");
    expect(firstResult.response.terminal).toBe(false);
    expect(firstResult.response.pagesProcessed).toBe(1);
    expect(priorGets).toHaveLength(1);
    expect(recordingUploads).toHaveLength(1);
    expect(recordingUploads[0]?.key).toBe(`recordings/v1/${DAY}/row52/${runId}/chunk-0001.rec`);
    expect(recordingUploads[0]?.bytes).toBeGreaterThan(0);

    // Chunk 2: resumes cursor via Worker /internal/engine-parts/ proxy, hits in-memory
    // priorRun cache (still only 1 GET for prior-snapshot.json.gz), survives a failing
    // recording upload non-fatally, and completes with all 2 vehicles!
    const failingRecWorkerFetch = makeWorkerProxyFetch({
      secret: "container-secret",
      bucket: combined.streaming,
      recordingUploads,
      failRecordingUpload: true,
      priorGets,
    });

    const secondResult = await executeContainerEngineChunk(
      {
        source: "row52",
        day: DAY,
        runId,
        cursor: firstResult.response.cursor,
        priorSnapshotKey,
        workerUrl: "https://worker.test",
        recording: { enabled: true, chunkSeq: 2 },
      },
      {
        secret: "container-secret",
        fetchImpl: upstreamFetch,
        workerFetchImpl: failingRecWorkerFetch,
        registeredOverride: syntheticRegistered,
      },
    );

    expect(secondResult.ok).toBe(true);

    if (!secondResult.ok) throw new Error(secondResult.error);

    expect(secondResult.response.status).toBe("complete");
    expect(secondResult.response.terminal).toBe(true);
    expect(secondResult.response.vehicles).toHaveLength(2);
    expect(secondResult.response.yards).toHaveLength(1);
    expect(priorGets).toHaveLength(1);
  });

  test("executeContainerEngineChunk carries over yesterday's cursor across UTC midnight when maxCarryoverDays=1 and rejects >1-day stale cursors", async () => {
    clearContainerPriorRunCache();
    const yesterday = Schema.decodeUnknownSync(IngestionDay)("2026-12-29");
    const today = Schema.decodeUnknownSync(IngestionDay)("2026-12-30");
    const twoDaysLater = Schema.decodeUnknownSync(IngestionDay)("2026-12-31");
    const yesterdayMs = Date.parse("2026-12-29T23:50:00Z");
    const todayMs = Date.parse("2026-12-30T00:05:00Z");
    const db = PgliteClient.layer({});
    const combined = createMemoryCombinedBucket();
    const runId = "row52-midnight-1";

    const priorKeyYesterday = enginePriorSnapshotR2Key({
      day: yesterday,
      source: "row52",
      runId,
    });

    const priorKeyToday = enginePriorSnapshotR2Key({
      day: today,
      source: "row52",
      runId,
    });

    const stalePriorKey = enginePriorSnapshotR2Key({
      day: twoDaysLater,
      source: "row52",
      runId: "row52-stale-1",
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* createInventory;
        const sql = yield* SqlClient.SqlClient;

        yield* sql`INSERT INTO inventory.yard(source, code, name, operator, address, city, state, postal_code, lat, lng, website_url, phone, email, updated_at)
          VALUES ('row52', 'row52-alpha', 'Row52 Alpha', 'Row52', '100 Main St', 'Oakland', 'CA', '94601', 37.8, -122.2, 'https://row52.test/alpha', NULL, NULL, ${PRIOR_PUBLISHED_AT})`;

        yield* sql`INSERT INTO inventory.vehicle(
            vin, source, year, make, model, source_make, source_model, color, stock_number,
            image_url, available_date, location_code, location_name, location_city, state, state_abbr,
            lat, lng, first_seen_at, last_seen_at, missing_since_at, missing_run_count
          ) VALUES
            ('1FAHP2J89EG000001', 'row52', 2014, 'Ford', 'Focus', 'FORD', 'FOCUS', 'Blue', 'STK-0001',
             NULL, '2026-12-28', 'row52-alpha', 'Row52 Alpha', 'Oakland', 'California', 'CA', 37.8, -122.2,
             ${PRIOR_PUBLISHED_AT}, ${PRIOR_PUBLISHED_AT}, NULL, 0),
            ('1FAHP2J89EG000002', 'row52', 2015, 'Ford', 'Fusion', 'FORD', 'FUSION', 'Red', 'STK-0002',
             NULL, '2026-12-28', 'row52-alpha', 'Row52 Alpha', 'Oakland', 'California', 'CA', 37.8, -122.2,
             ${PRIOR_PUBLISHED_AT}, ${PRIOR_PUBLISHED_AT}, NULL, 0)`;

        yield* streamEnginePriorRunSnapshotToR2("row52", combined.handoff, priorKeyYesterday);
        yield* streamEnginePriorRunSnapshotToR2("row52", combined.handoff, priorKeyToday);
        yield* streamEnginePriorRunSnapshotToR2("row52", combined.handoff, stalePriorKey);
      }).pipe(Effect.provide(db)),
    );

    const recordingUploads: Array<{ readonly key: string; readonly bytes: number }> = [];
    const priorGets: string[] = [];

    const workerFetch = makeWorkerProxyFetch({
      secret: "container-secret",
      bucket: combined.streaming,
      recordingUploads,
      priorGets,
    });

    const seenUrls: string[] = [];

    const upstreamFetch: FetchLike = async (input) => {
      const url = String(input);
      seenUrls.push(url);

      if (url.endsWith("/page-1")) {
        return new Response(
          JSON.stringify({
            rows: [{ vin: "1FAHP2J89EG000001", year: 2014, make: "Ford", model: "Focus" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      return new Response(
        JSON.stringify({
          rows: [{ vin: "1FAHP2J89EG000002", year: 2015, make: "Ford", model: "Fusion" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const syntheticRegistered = registerEngineSource(makeSyntheticRow52Definition(1));

    // Chunk 1 on yesterday (23:50Z): processes page 1 and pauses.
    const chunk1 = await executeContainerEngineChunk(
      {
        source: "row52",
        day: yesterday,
        runId,
        priorSnapshotKey: priorKeyYesterday,
        workerUrl: "https://worker.test",
        maxCarryoverDays: 1,
      },
      {
        secret: "container-secret",
        fetchImpl: upstreamFetch,
        workerFetchImpl: workerFetch,
        registeredOverride: syntheticRegistered,
        now: () => yesterdayMs,
      },
    );

    expect(chunk1.ok).toBe(true);

    if (!chunk1.ok) throw new Error(chunk1.error);

    expect(chunk1.response.status).toBe("paused");
    expect(seenUrls).toEqual(["https://row52.test/api/page-1"]);

    // 2-day-old stale cursor on twoDaysLater is rejected with restart: true (does not carry over >1 day).
    const staleUrls: string[] = [];

    const staleChunk = await executeContainerEngineChunk(
      {
        source: "row52",
        day: twoDaysLater,
        runId: "row52-stale-1",
        cursor: chunk1.response.cursor,
        priorSnapshotKey: stalePriorKey,
        workerUrl: "https://worker.test",
        maxCarryoverDays: 1,
      },
      {
        secret: "container-secret",
        fetchImpl: async (input) => {
          const url = String(input);
          staleUrls.push(url);

          return new Response(
            JSON.stringify({
              rows: [{ vin: "1FAHP2J89EG000001", year: 2014, make: "Ford", model: "Focus" }],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
        workerFetchImpl: workerFetch,
        registeredOverride: syntheticRegistered,
        now: () => todayMs,
      },
    );

    expect(staleChunk.ok).toBe(true);

    if (!staleChunk.ok) throw new Error(staleChunk.error);

    expect(staleChunk.response.restart).toBe(true);
    expect(staleUrls).toEqual(["https://row52.test/api/page-1"]);

    // Chunk 2 on today (00:05Z): carries over yesterday's cursor without re-fetching page 1 and completes with both vehicles!
    const chunk2 = await executeContainerEngineChunk(
      {
        source: "row52",
        day: today,
        runId: "row52-today-run",
        cursor: chunk1.response.cursor,
        priorSnapshotKey: priorKeyToday,
        workerUrl: "https://worker.test",
        maxCarryoverDays: 1,
      },
      {
        secret: "container-secret",
        fetchImpl: upstreamFetch,
        workerFetchImpl: workerFetch,
        registeredOverride: syntheticRegistered,
        now: () => todayMs,
      },
    );

    expect(chunk2.ok).toBe(true);

    if (!chunk2.ok) throw new Error(chunk2.error);

    expect(chunk2.response.status).toBe("complete");
    expect(chunk2.response.restart).toBeUndefined();
    expect(chunk2.response.vehicles).toHaveLength(2);
    expect(seenUrls).toEqual(["https://row52.test/api/page-1", "https://row52.test/api/page-2"]);
  });

  test("executeContainerEngineChunk cleans up yesterday's corrupt carried-over engine-parts via scope.day=priorEnvelope.day before restarting on today", async () => {
    clearContainerPriorRunCache();
    const yesterday = Schema.decodeUnknownSync(IngestionDay)("2026-12-29");
    const today = Schema.decodeUnknownSync(IngestionDay)("2026-12-30");
    const yesterdayMs = Date.parse("2026-12-29T23:50:00Z");
    const todayMs = Date.parse("2026-12-30T00:05:00Z");
    const db = PgliteClient.layer({});
    const combined = createMemoryCombinedBucket();
    const runId = "row52-corrupt-mid-1";

    const priorKeyYesterday = enginePriorSnapshotR2Key({
      day: yesterday,
      source: "row52",
      runId,
    });

    const priorKeyToday = enginePriorSnapshotR2Key({
      day: today,
      source: "row52",
      runId,
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* createInventory;
        const sql = yield* SqlClient.SqlClient;

        yield* sql`INSERT INTO inventory.yard(source, code, name, operator, address, city, state, postal_code, lat, lng, website_url, phone, email, updated_at)
          VALUES ('row52', 'row52-alpha', 'Row52 Alpha', 'Row52', '100 Main St', 'Oakland', 'CA', '94601', 37.8, -122.2, 'https://row52.test/alpha', NULL, NULL, ${PRIOR_PUBLISHED_AT})`;

        yield* streamEnginePriorRunSnapshotToR2("row52", combined.handoff, priorKeyYesterday);
        yield* streamEnginePriorRunSnapshotToR2("row52", combined.handoff, priorKeyToday);
      }).pipe(Effect.provide(db)),
    );

    const workerFetch = makeWorkerProxyFetch({
      secret: "container-secret",
      bucket: combined.streaming,
      recordingUploads: [],
      priorGets: [],
    });

    const upstreamFetch: FetchLike = async (input) => {
      const url = String(input);

      if (url.endsWith("/page-1")) {
        return new Response(
          JSON.stringify({
            rows: [{ vin: "1FAHP2J89EG000001", year: 2014, make: "Ford", model: "Focus" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      return new Response(
        JSON.stringify({
          rows: [{ vin: "1FAHP2J89EG000002", year: 2015, make: "Ford", model: "Fusion" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const syntheticRegistered = registerEngineSource(makeSyntheticRow52Definition(1));

    const chunk1 = await executeContainerEngineChunk(
      {
        source: "row52",
        day: yesterday,
        runId,
        priorSnapshotKey: priorKeyYesterday,
        workerUrl: "https://worker.test",
        maxCarryoverDays: 1,
      },
      {
        secret: "container-secret",
        fetchImpl: upstreamFetch,
        workerFetchImpl: workerFetch,
        registeredOverride: syntheticRegistered,
        now: () => yesterdayMs,
      },
    );

    expect(chunk1.ok).toBe(true);

    if (!chunk1.ok) throw new Error(chunk1.error);

    const yesterdayPrefix = `engine-parts/${yesterday}/row52/${runId}/`;

    const yesterdayVehicleKey = combined
      .keys()
      .find((k) => k.startsWith(yesterdayPrefix) && k.includes("vehicles-"));

    expect(yesterdayVehicleKey).toBeDefined();

    if (yesterdayVehicleKey !== undefined) {
      combined.objects.set(yesterdayVehicleKey, {
        bytes: new Uint8Array([1, 2, 3]),
        contentType: "application/gzip",
      });
    }

    // Resuming on today hits the corrupt vehicle part, cleans up yesterday's touched engine-parts
    // under scope.day=priorEnvelope.day, and restarts cleanly on today with restart: true.
    const chunk2 = await executeContainerEngineChunk(
      {
        source: "row52",
        day: today,
        runId: "row52-corrupt-today-1",
        cursor: chunk1.response.cursor,
        priorSnapshotKey: priorKeyToday,
        workerUrl: "https://worker.test",
        maxCarryoverDays: 1,
      },
      {
        secret: "container-secret",
        fetchImpl: upstreamFetch,
        workerFetchImpl: workerFetch,
        registeredOverride: syntheticRegistered,
        now: () => todayMs,
      },
    );

    expect(chunk2.ok).toBe(true);

    if (!chunk2.ok) throw new Error(chunk2.error);

    expect(chunk2.response.status).toBe("paused");
    expect(chunk2.response.restart).toBe(true);
    expect(
      combined
        .keys()
        .filter(
          (k) =>
            k.startsWith(yesterdayPrefix) && (k.includes("vehicles-") || k.includes("cursor-")),
        ),
    ).toEqual([]);
    expect(
      combined
        .keys()
        .some((k) => k.startsWith(`engine-parts/${today}/row52/row52-corrupt-today-1/`)),
    ).toBe(true);
  });

  test("createBunProxyTransportAdapter rotates Evomi sticky session once on transient socket drop and redacts credentials", async () => {
    const seenProxies: Array<string | undefined> = [];

    const adapter = createBunProxyTransportAdapter({
      proxyUrl: "http://evomiuser:supersecretpass_country-US@rp.evomi.com:1000",
      fetchImpl: async (_input, init) => {
        const proxy =
          init !== undefined && "proxy" in init && Predicate.isString(init.proxy)
            ? init.proxy
            : undefined;

        seenProxies.push(proxy);

        if (seenProxies.length === 1) {
          throw new Error(
            "ECONNRESET via http://evomiuser:supersecretpass_country-US@rp.evomi.com:1000",
          );
        }

        return new Response('{"ok":true}', {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    const ok = await Effect.runPromise(
      adapter.send({
        url: "https://yard.test/api",
        method: "GET",
        headers: {},
        timeoutMs: 5_000,
        maxBodyBytes: 1024 * 1024,
        signal: new AbortController().signal,
      }),
    );

    expect(ok.status).toBe(200);
    expect(seenProxies).toHaveLength(2);
    expect(seenProxies[0]).toContain("_session-");
    expect(seenProxies[1]).toContain("_session-");
    expect(seenProxies[0]).not.toBe(seenProxies[1]);

    // Verify credentials are redacted when both attempts fail.
    const failingAdapter = createBunProxyTransportAdapter({
      proxyUrl: "http://evomiuser:supersecretpass_country-US@rp.evomi.com:1000",
      fetchImpl: async () => {
        throw new Error(
          "TLS failure talking to http://evomiuser:supersecretpass_country-US@rp.evomi.com:1000",
        );
      },
    });

    const failed = await Effect.runPromise(
      Effect.result(
        failingAdapter.send({
          url: "https://yard.test/api",
          method: "GET",
          headers: {},
          timeoutMs: 5_000,
          maxBodyBytes: 1024 * 1024,
          signal: new AbortController().signal,
        }),
      ),
    );

    expect(Result.isFailure(failed)).toBe(true);

    if (Result.isFailure(failed)) {
      expect(failed.failure.detail).not.toContain("supersecretpass");
    }
  });
});

const WireContainerRequestSchema = Schema.fromJsonString(
  Schema.Struct({
    source: Schema.String,
    day: Schema.String,
    runId: Schema.String,
    engineMode: Schema.optionalKey(Schema.String),
    priorSnapshotKey: Schema.optionalKey(Schema.String),
    workerUrl: Schema.optionalKey(Schema.String),
    maxCarryoverDays: Schema.optionalKey(Schema.Int),
    cursor: Schema.optionalKey(Schema.Json),
    batchContinuation: Schema.optionalKey(
      Schema.Struct({
        id: Schema.String,
        offset: Schema.Int,
      }),
    ),
  }),
);

type SeenContainerPayload = typeof WireContainerRequestSchema.Type & {
  readonly slotName: string;
};

describe("DailyIngestion runDuePass container unified engine routing", () => {
  test("streams prior-snapshot.json.gz once, dispatches to container runner, drains batchContinuation, publishes to Postgres, and cleans up R2", async () => {
    clearContainerPriorRunCache();
    const db = PgliteClient.layer({});
    const combined = createMemoryCombinedBucket();
    const stoppedSlots: string[] = [];
    const seenContainerPayloads: SeenContainerPayload[] = [];
    const priorGets: string[] = [];
    const recordingUploads: Array<{ readonly key: string; readonly bytes: number }> = [];

    const priorVehicles: CensusVehicle[] = [
      {
        source: "row52",
        vin: "1FAHP2J89EG100001",
        year: 2014,
        make: "Ford",
        model: "Focus",
        sourceMake: "FORD",
        sourceModel: "FOCUS",
        color: "Blue",
        stockNumber: "STK-0001",
        imageUrl: null,
        availableDate: "2026-12-28",
        locationCode: TEST_CENSUS_YARD.code,
        locationName: TEST_CENSUS_YARD.name,
        locationCity: TEST_CENSUS_YARD.city,
        state: "California",
        stateAbbr: "CA",
        lat: 37.8,
        lng: -122.2,
        section: null,
        row: "12",
        space: null,
        detailsUrl: "https://row52.test/v/1FAHP2J89EG100001",
        partsUrl: null,
        pricesUrl: null,
        engine: null,
        trim: null,
        transmission: null,
      },
      {
        source: "row52",
        vin: "1FAHP2J89EG100002",
        year: 2015,
        make: "Ford",
        model: "Fusion",
        sourceMake: "FORD",
        sourceModel: "FUSION",
        color: "Red",
        stockNumber: "STK-0002",
        imageUrl: null,
        availableDate: "2026-12-28",
        locationCode: TEST_CENSUS_YARD.code,
        locationName: TEST_CENSUS_YARD.name,
        locationCity: TEST_CENSUS_YARD.city,
        state: "California",
        stateAbbr: "CA",
        lat: 37.8,
        lng: -122.2,
        section: null,
        row: "14",
        space: null,
        detailsUrl: "https://row52.test/v/1FAHP2J89EG100002",
        partsUrl: null,
        pricesUrl: null,
        engine: null,
        trim: null,
        transmission: null,
      },
    ];

    const workerFetch = makeWorkerProxyFetch({
      secret: "test-container-secret",
      bucket: combined.streaming,
      recordingUploads,
      priorGets,
    });

    const upstreamFetch: FetchLike = async (input) => {
      const url = input instanceof URL ? input.href : input;

      if (url === "https://row52.test/api/page-1") {
        return new Response(
          JSON.stringify({
            rows: [{ vin: "1FAHP2J89EG100001", year: 2014, make: "Ford", model: "Focus" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      if (url === "https://row52.test/api/page-2") {
        return new Response(
          JSON.stringify({
            rows: [{ vin: "1FAHP2J89EG100002", year: 2015, make: "Ford", model: "Fusion" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      return new Response("not found", { status: 404 });
    };

    const syntheticRegistered = registerEngineSource(makeSyntheticRow52Definition());

    // Simulate container-side batchContinuation slicing (1 vehicle per slice)
    // directly around executeContainerEngineChunk to prove DailyIngestion drains
    // multi-slice responses cleanly.
    let pendingSlice: {
      readonly id: string;
      readonly vehicles: ChunkResponse["vehicles"];
      readonly finalResponse: Omit<ChunkResponse, "vehicles">;
    } | null = null;

    const passConfig = ConfigProvider.layer(
      ConfigProvider.fromUnknown({
        INGESTION_CONTAINER_SECRET: "test-container-secret",
        INGESTION_WORKER_URL: "https://worker.test",
        INGESTION_ENABLED_SOURCES: "row52",
      }),
    );

    const { passResult, liveCountAfter } = await Effect.runPromise(
      Effect.gen(function* () {
        yield* setupSchema;
        const sql = yield* SqlClient.SqlClient;

        yield* sql.withTransaction(
          reconcileYardInventory(
            {
              yards: [TEST_CENSUS_YARD],
              vehicles: priorVehicles,
              observedVins: priorVehicles.map((v) => v.vin),
            },
            PRIOR_PUBLISHED_AT,
            {
              source: "row52",
              code: TEST_CENSUS_YARD.code,
              keepsOwner: () => false,
            },
          ),
        );

        yield* seedSourceCensusBaseline({
          source: "row52",
          runId: "seed-row52",
          publishedAt: PRIOR_PUBLISHED_AT,
          accepted: priorVehicles.length,
          sha256: "a".repeat(64),
          yards: [{ code: TEST_CENSUS_YARD.code, accepted: priorVehicles.length }],
        });

        const result = yield* runDuePass(
          { day: DAY, requestedSources: ["row52"], republish: false },
          db,
          () => Effect.succeed({ status: 500, text: "HTTP worker must not run for row52" }),
          (slotName, body) =>
            Effect.promise(async () => {
              const parsed = Schema.decodeUnknownSync(WireContainerRequestSchema)(body);
              seenContainerPayloads.push({ slotName, ...parsed });

              if (parsed.batchContinuation !== undefined && pendingSlice !== null) {
                const finalResp: ChunkResponse = {
                  ...pendingSlice.finalResponse,
                  vehicles: pendingSlice.vehicles.slice(1),
                };

                pendingSlice = null;

                return { status: 200, text: JSON.stringify(finalResp) };
              }

              const exec = await executeContainerEngineChunk(parsed, {
                secret: "test-container-secret",
                fetchImpl: upstreamFetch,
                workerFetchImpl: workerFetch,
                registeredOverride: syntheticRegistered,
              });

              if (!exec.ok) {
                return { status: exec.status, text: JSON.stringify({ error: exec.error }) };
              }

              const { vehicles, ...rest } = exec.response;
              pendingSlice = {
                id: "slice-1",
                vehicles,
                finalResponse: rest,
              };

              return {
                status: 200,
                text: JSON.stringify({
                  source: "row52",
                  status: "paused",
                  terminal: false,
                  cursor: parsed.cursor ?? null,
                  pagesProcessed: 0,
                  raw: 0,
                  processed: 0,
                  rejected: 0,
                  duplicateVehicles: 0,
                  vehicles: vehicles.slice(0, 1),
                  yards: [],
                  observedVins: [],
                  errors: [],
                  batchContinuation: { id: "slice-1", offset: 1 },
                }),
              };
            }),
          (slotName) =>
            Effect.sync(() => {
              stoppedSlots.push(slotName);
            }),
          () => Effect.void,
          () => Effect.void,
          () => Effect.succeed(true),
          () => Effect.succeed({ status: "missing" as const }),
          (src) => createSourceProgressStore(combined.handoff, src),
          {
            load: () => Effect.succeed({ status: "missing" as const }),
            save: () => Effect.succeed(true),
            delete: () => Effect.void,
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
            engineBucket: combined.handoff,
            isContainerUnifiedEngineSource: (source) => source === "row52",
            saveCensus: (census) => publishSourceCensus(census).pipe(Effect.provide(db)),
          },
        );

        const countRows = yield* sql<{ readonly count: string }>`
          SELECT count(*)::text AS count
          FROM inventory.vehicle
          WHERE source = 'row52' AND missing_since_at IS NULL`;

        return {
          passResult: result,
          liveCountAfter: Number(countRows[0]?.count ?? "0"),
        };
      }).pipe(Effect.provide(db), Effect.provide(passConfig)),
    );

    expect(passResult.status).toBe("ok");
    expect(passResult.outcomes).toHaveLength(1);
    expect(passResult.outcomes[0]?.status).toBe("published");
    expect(liveCountAfter).toBe(2);

    // Dispatched 2 RPC calls (initial + 1 batchContinuation), both with engineMode='unified'
    // and the same priorSnapshotKey, while fetching prior-snapshot.json.gz only ONCE.
    expect(seenContainerPayloads).toHaveLength(2);
    expect(seenContainerPayloads[0]?.engineMode).toBe("unified");
    expect(seenContainerPayloads[0]?.workerUrl).toBe("https://worker.test");
    expect(String(seenContainerPayloads[0]?.priorSnapshotKey)).toMatch(
      /^engine-parts\/\d{4}-\d{2}-\d{2}\/row52\/.*\/prior-snapshot\.json\.gz$/u,
    );
    expect(seenContainerPayloads[1]?.batchContinuation).toEqual({ id: "slice-1", offset: 1 });
    expect(priorGets).toHaveLength(1);

    // Container slot stopped after lane finished.
    expect(stoppedSlots).toEqual(["pool-large-1"]);

    // All engine-parts/ keys (including prior-snapshot.json.gz) cleaned up after publish.
    expect(combined.keys().filter((k) => k.startsWith(`engine-parts/${DAY}/row52/`))).toEqual([]);
  });

  test("runDuePass production wiring carries over yesterday's container unified engine checkpoint across UTC midnight with maxCarryoverDays=1 and cleans up all R2 keys on publish", async () => {
    clearContainerPriorRunCache();
    const dayStartMs = Date.parse(`${DAY}T00:00:00.000Z`);
    const yesterday = DAY;

    const today = Schema.decodeUnknownSync(IngestionDay)(
      new Date(dayStartMs + 86_400_000).toISOString().slice(0, 10),
    );

    const yesterdayMs = dayStartMs + 23 * 3_600_000 + 50 * 60_000;
    const todayMs = dayStartMs + 86_400_000 + 5 * 60_000;
    const db = PgliteClient.layer({});
    const combined = createMemoryCombinedBucket();
    const seenContainerPayloads: SeenContainerPayload[] = [];
    const yesterdayUrls: string[] = [];
    const todayUrls: string[] = [];
    let phase: "yesterday" | "today" = "yesterday";
    let currentNowMs = yesterdayMs;

    const priorVehicles: CensusVehicle[] = [
      {
        source: "row52",
        vin: "1FAHP2J89EG200001",
        year: 2014,
        make: "Ford",
        model: "Focus",
        sourceMake: "FORD",
        sourceModel: "FOCUS",
        color: "Blue",
        stockNumber: "STK-0001",
        imageUrl: null,
        availableDate: "2026-12-28",
        locationCode: TEST_CENSUS_YARD.code,
        locationName: TEST_CENSUS_YARD.name,
        locationCity: TEST_CENSUS_YARD.city,
        state: "California",
        stateAbbr: "CA",
        lat: 37.8,
        lng: -122.2,
        section: null,
        row: "12",
        space: null,
        detailsUrl: "https://row52.test/v/1FAHP2J89EG200001",
        partsUrl: null,
        pricesUrl: null,
        engine: null,
        trim: null,
        transmission: null,
      },
      {
        source: "row52",
        vin: "1FAHP2J89EG200002",
        year: 2015,
        make: "Ford",
        model: "Fusion",
        sourceMake: "FORD",
        sourceModel: "FUSION",
        color: "Red",
        stockNumber: "STK-0002",
        imageUrl: null,
        availableDate: "2026-12-28",
        locationCode: TEST_CENSUS_YARD.code,
        locationName: TEST_CENSUS_YARD.name,
        locationCity: TEST_CENSUS_YARD.city,
        state: "California",
        stateAbbr: "CA",
        lat: 37.8,
        lng: -122.2,
        section: null,
        row: "14",
        space: null,
        detailsUrl: "https://row52.test/v/1FAHP2J89EG200002",
        partsUrl: null,
        pricesUrl: null,
        engine: null,
        trim: null,
        transmission: null,
      },
    ];

    const workerFetch = makeWorkerProxyFetch({
      secret: "test-container-secret",
      bucket: combined.streaming,
      recordingUploads: [],
      priorGets: [],
    });

    const upstreamFetch: FetchLike = async (input) => {
      const url = String(input);

      if (phase === "yesterday") yesterdayUrls.push(url);
      else todayUrls.push(url);

      if (url === "https://row52.test/api/page-1") {
        return new Response(
          JSON.stringify({
            rows: [{ vin: "1FAHP2J89EG200001", year: 2014, make: "Ford", model: "Focus" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      if (phase === "yesterday" && url === "https://row52.test/api/page-2") {
        return new Response("Too Many Requests", {
          status: 429,
          headers: { "retry-after": "120", "content-type": "text/plain" },
        });
      }

      return new Response(
        JSON.stringify({
          rows: [{ vin: "1FAHP2J89EG200002", year: 2015, make: "Ford", model: "Fusion" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const syntheticRegistered = registerEngineSource(makeSyntheticRow52Definition(1));

    const passConfig = ConfigProvider.layer(
      ConfigProvider.fromUnknown({
        INGESTION_CONTAINER_SECRET: "test-container-secret",
        INGESTION_ENABLED_SOURCES: "row52",
        INGESTION_WORKER_URL: "https://worker.test",
      }),
    );

    const clock = spyOn(Date, "now").mockImplementation(() => currentNowMs);

    try {
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          yield* setupSchema;
          const sql = yield* SqlClient.SqlClient;

          yield* sql.withTransaction(
            reconcileYardInventory(
              {
                yards: [TEST_CENSUS_YARD],
                vehicles: priorVehicles,
                observedVins: priorVehicles.map((v) => v.vin),
              },
              PRIOR_PUBLISHED_AT,
              {
                source: "row52",
                code: TEST_CENSUS_YARD.code,
                keepsOwner: () => false,
              },
            ),
          );

          yield* seedSourceCensusBaseline({
            source: "row52",
            runId: "seed-row52-midnight-due",
            publishedAt: PRIOR_PUBLISHED_AT,
            accepted: priorVehicles.length,
            sha256: "a".repeat(64),
            yards: [{ code: TEST_CENSUS_YARD.code, accepted: priorVehicles.length }],
          });

          const dbLayer = Layer.succeed(SqlClient.SqlClient, sql);

          const invokePass = (day: typeof IngestionDay.Type) =>
            runDuePass(
              { day, requestedSources: ["row52"], republish: false },
              dbLayer,
              () => Effect.succeed({ status: 500, text: "unexpected legacy http" }),
              () => Effect.succeed({ status: 500, text: "unexpected legacy container" }),
              () => Effect.void,
              () => Effect.void,
              () => Effect.void,
              () => Effect.succeed(true),
              () => Effect.succeed({ status: "missing" as const }),
              (source) => createSourceProgressStore(combined.handoff, source),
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
                engineBucket: combined.handoff,
                isContainerUnifiedEngineSource: (source) => source === "row52",
                callContainerEngineChunk: (slotName, body) =>
                  Effect.promise(async () => {
                    const wire = Schema.decodeUnknownSync(WireContainerRequestSchema)(body);
                    seenContainerPayloads.push({ ...wire, slotName });

                    const executed = await executeContainerEngineChunk(
                      {
                        source: wire.source,
                        day: wire.day,
                        runId: wire.runId,
                        ...(wire.priorSnapshotKey !== undefined
                          ? { priorSnapshotKey: wire.priorSnapshotKey }
                          : undefined),
                        ...(wire.workerUrl !== undefined
                          ? { workerUrl: wire.workerUrl }
                          : undefined),
                        ...(wire.maxCarryoverDays !== undefined
                          ? { maxCarryoverDays: wire.maxCarryoverDays }
                          : undefined),
                        ...(wire.cursor !== undefined ? { cursor: wire.cursor } : undefined),
                      },
                      {
                        secret: "test-container-secret",
                        fetchImpl: upstreamFetch,
                        workerFetchImpl: workerFetch,
                        registeredOverride: syntheticRegistered,
                        now: () => currentNowMs,
                        sleep: () => Effect.void,
                      },
                    );

                    if (!executed.ok) {
                      return {
                        status: executed.status,
                        text: JSON.stringify({ error: executed.error }),
                      };
                    }

                    return { status: 200, text: JSON.stringify(executed.response) };
                  }),
              },
            );

          // Pass 1 on yesterday (23:50Z): processes page 1, hits 429 on page 2, saves checkpoint under yesterday.
          const pass1 = yield* invokePass(yesterday);
          const keysAfterPass1 = combined.keys();

          // Pass 2 on today (00:05Z): production runDuePass must pass resumeDays + maxCarryoverDays=1,
          // adopt yesterday's checkpoint, fetch ONLY page 2, publish both vehicles, and clean up all R2 keys!
          phase = "today";
          currentNowMs = todayMs;
          const pass2 = yield* invokePass(today);
          const keysAfterPass2 = combined.keys();

          return { pass1, keysAfterPass1, pass2, keysAfterPass2 };
        }).pipe(Effect.provide(Layer.mergeAll(db, passConfig))),
      );

      expect(result.pass1.outcomes.find((o) => o.source === "row52")?.status).toBe("held");
      expect(result.keysAfterPass1).toContain(`progress/v2/${yesterday}/row52.json`);
      expect(yesterdayUrls).toEqual([
        "https://row52.test/api/page-1",
        "https://row52.test/api/page-2",
      ]);

      const todayPayloads = seenContainerPayloads.filter((p) => p.day === today);

      expect(todayPayloads).toHaveLength(1);
      expect(todayPayloads[0]?.maxCarryoverDays).toBe(1);
      expect(todayPayloads[0]?.cursor).toBeDefined();
      expect(todayUrls).toEqual(["https://row52.test/api/page-2"]);

      expect(result.pass2.outcomes.find((o) => o.source === "row52")).toMatchObject({
        source: "row52",
        status: "published",
        accepted: 2,
      });
      expect(result.keysAfterPass2).toEqual([]);
    } finally {
      clock.mockRestore();
    }
  });
});

describe("buildEngineContainerRunner bundle verification", () => {
  test("emits a self-contained Effect-v4 bundle exporting executeContainerEngineChunk", async () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "jyi-engine-runner-"));
    const outFile = path.join(outDir, "engine-container-runner.js");

    try {
      const built = await buildEngineContainerRunner(outFile);

      expect(built.outFile).toBe(outFile);
      expect(built.bytes).toBeGreaterThan(100_000);
      expect(built.bytes).toBeLessThan(16 * 1024 * 1024);

      const mod: unknown = await import(outFile);

      if (
        !Predicate.isObject(mod) ||
        !("executeContainerEngineChunk" in mod) ||
        !Predicate.isFunction(mod.executeContainerEngineChunk)
      ) {
        throw new Error("Expected executeContainerEngineChunk export in built bundle.");
      }

      const rawSmoke: unknown = await mod.executeContainerEngineChunk({
        source: "row52",
        day: DAY,
        runId: "bundle-smoke-1",
        smoke: true,
      });

      const smoke = Schema.decodeUnknownSync(
        Schema.Struct({
          ok: Schema.Literal(true),
          response: Schema.Struct({
            source: Schema.String,
            status: Schema.String,
          }),
        }),
      )(rawSmoke);

      expect(smoke.ok).toBe(true);
      expect(smoke.response.source).toBe("row52");
      expect(smoke.response.status).toBe("paused");
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  });
});
