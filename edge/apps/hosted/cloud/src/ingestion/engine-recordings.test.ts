import { createHash } from "node:crypto";
import {
  VehicleResult,
  YardService,
  inventoryVinWithCheckDigit,
  type SourceDefinition,
  type YardDefinition,
} from "@junkyard-index/crawlers/engine/public";
import {
  createHttpTransportAdapter,
  type FetchLike,
  type TransportAdapter,
  type TransportRawResponse,
} from "@junkyard-index/crawlers/engine/transport";
import {
  decodeRecordingBundle,
  recordedRunFromBundles,
  replayRecordedRun,
} from "@junkyard-index/crawlers/testing/replay";
import { describe, expect, spyOn, test } from "bun:test";
import { Cause, Effect, Exit, Fiber, Logger, Schema } from "effect";
import {
  createEngineChunkRecorder,
  createIsolateRecordingBudget,
  ENGINE_RECORDING_MAX_BUNDLE_COMPRESSED_BYTES,
  ENGINE_RECORDING_MAX_ISOLATE_COMPRESSED_BYTES,
  ENGINE_RECORDING_MAX_PAGE_RAW_BYTES,
  ENGINE_RECORDING_MAX_REQUEST_BODY_BYTES,
  wrapTransportsWithRecorder,
  type IsolateRecordingBudget,
} from "./engine-recordings.ts";
import {
  createEngineTransportRegistry,
  createRemoteEngineFetchAdapter,
  createUnifiedEngineChunkRunner,
  registerEngineSource,
} from "./engine-runner.ts";
import type { HandoffBucket } from "./handoff-store.ts";
import { buildRecordingChunkKey, parseRecordingUploadPath } from "./recordings.ts";

const DAY = "2026-12-30";

const VALID_VIN_1 = "1HGCM82633A004352";
const VALID_VIN_2 = "JH4TB2H26CC000000";

const TEST_YARD: YardDefinition = {
  code: "main",
  name: "Test Salvage Main",
  operator: "Test Salvage",
  address: "100 Main St",
  city: "Dayton",
  state: "OH",
  stateName: "Ohio",
  postalCode: "45402",
  lat: 39.7589,
  lng: -84.1916,
  websiteUrl: "https://yard.example.test",
  phone: "555-0100",
  email: null,
  service: YardService.resolve("joliet", "main"),
  initialMinimumCount: 1,
};

interface TestRow {
  readonly vin: string;
  readonly year: number;
  readonly make: string;
  readonly model: string;
  readonly stock: string;
}

const TestRowsPayloadSchema = Schema.Struct({
  rows: Schema.Array(
    Schema.Struct({
      vin: Schema.String,
      year: Schema.Int,
      make: Schema.String,
      model: Schema.String,
      stock: Schema.String,
    }),
  ),
});

const decodeTestRowsPayload = Schema.decodeUnknownSync(
  Schema.fromJsonString(TestRowsPayloadSchema),
);

interface RecordedBucketEntry {
  readonly bytes: Uint8Array;
  readonly contentType: string | undefined;
  readonly customMetadata: Readonly<Record<string, string>> | undefined;
}

function createMemoryRecordingBucket(options?: {
  readonly failRecordingPut?: boolean | undefined;
  readonly hangRecordingPut?: boolean | undefined;
  readonly interruptRecordingPut?: boolean | undefined;
  readonly onRecordingPutStart?: (() => void) | undefined;
}) {
  const store = new Map<string, RecordedBucketEntry>();

  const bucket: HandoffBucket = {
    put: (key, value, putOpts) => {
      if (key.startsWith("recordings/v1/")) {
        options?.onRecordingPutStart?.();

        if (options?.hangRecordingPut === true) {
          return Effect.never;
        }

        if (options?.interruptRecordingPut === true) {
          return Effect.interrupt;
        }

        if (options?.failRecordingPut === true) {
          return Effect.fail(new Error("Simulated R2 500 on recordings/v1/"));
        }
      }

      return Effect.sync(() => {
        const bytes = Schema.is(Schema.String)(value)
          ? new TextEncoder().encode(value)
          : new Uint8Array(value);

        store.set(key, {
          bytes,
          contentType: putOpts?.httpMetadata?.contentType,
          customMetadata: putOpts?.customMetadata,
        });
      });
    },
    get: (key) =>
      Effect.sync(() => {
        const entry = store.get(key);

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
        const list = Schema.is(Schema.String)(keys) ? [keys] : keys;

        for (const k of list) store.delete(k);
      }),
    list: (opts) =>
      Effect.sync(() => {
        const prefix = opts?.prefix ?? "";

        const objects = [...store.keys()]
          .filter((k) => k.startsWith(prefix))
          .sort()
          .map((key) => ({ key }));

        return { objects, truncated: false };
      }),
  };

  return {
    bucket,
    store,
    recordingKeys: () => [...store.keys()].filter((k) => k.startsWith("recordings/v1/")).sort(),
  };
}

function makeIncompressibleBytes(seed: number, length: number): Uint8Array {
  const out = new Uint8Array(length);
  let x = (seed * 2654435761 + 1) >>> 0;

  for (let i = 0; i < length; i += 4) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out[i] = x & 0xff;

    if (i + 1 < length) out[i + 1] = (x >>> 8) & 0xff;

    if (i + 2 < length) out[i + 2] = (x >>> 16) & 0xff;

    if (i + 3 < length) out[i + 3] = (x >>> 24) & 0xff;
  }

  return out;
}

const EMPTY_PRIOR_RUN = { priorCountsByYard: new Map<string, number>() };

function createTwoPageProxySource(): SourceDefinition<TestRow, undefined> {
  return {
    source: "pickers",
    yards: { kind: "static", yards: [TEST_YARD] },
    site: {
      baseUrl: "https://yard.example.test",
      platform: "test-recording",
      transport: "proxy",
    },
    start: () => ({
      pages: [
        {
          key: "p1",
          kind: "listing",
          url: "https://yard.example.test/inventory",
          expectedMime: "application/json",
          yardCode: "main",
        },
      ],
      initialState: undefined,
    }),
    read: (page, body) => {
      const parsed = decodeTestRowsPayload(body.body);
      const cars = parsed.rows.map((row) => ({ yardCode: "main", identityKey: row.vin, row }));

      if (page.key === "p1") {
        return {
          cars,
          next: [
            {
              key: "p2",
              kind: "listing",
              url: "https://yard.example.test/api/search",
              method: "POST",
              contentType: "application/json",
              body: JSON.stringify({ yard_id: "main", page: 2, make: "TOYOTA" }),
              expectedMime: "application/json",
              yardCode: "main",
            },
          ],
        };
      }

      return { cars };
    },
    toVehicle: (row, yard) => {
      const vin = inventoryVinWithCheckDigit(row.vin, String(row.year));

      if (vin === null) return VehicleResult.rejected("bad-vin", row.vin);

      return VehicleResult.accepted({
        source: "pickers",
        vin,
        year: row.year,
        make: row.make,
        model: row.model,
        stockNumber: row.stock,
        color: null,
        imageUrl: null,
        availableDate: DAY,
        locationCode: yard.code,
        locationName: yard.name,
        locationCity: yard.city,
        state: yard.stateName,
        stateAbbr: yard.state,
        lat: yard.lat ?? 39.7589,
        lng: yard.lng ?? -84.1916,
        section: null,
        row: null,
        space: null,
        detailsUrl: null,
        partsUrl: null,
        pricesUrl: null,
        engine: null,
        trim: null,
        transmission: null,
      });
    },
  };
}

describe("unified engine cost-conscious R2 page recordings", () => {
  test("key format matches RECORDING_CHUNK_KEY_RE and respects recording toggle + smoke skip", async () => {
    const key = buildRecordingChunkKey({
      day: DAY,
      source: "pickers",
      runId: "cf-pickers/2026:1",
      chunkSeq: 3,
    });

    expect(key).toBe("recordings/v1/2026-12-30/pickers/cf-pickers_2026_1/chunk-0003.rec");
    expect(parseRecordingUploadPath(`/internal/recordings/${key}`)).toBe(key);

    const def = createTwoPageProxySource();
    const budget = createIsolateRecordingBudget();

    const makeMockAdapter = (): TransportAdapter => ({
      kind: "proxy",
      name: "test-proxy",
      send: (req) => {
        const body = req.url.endsWith("/inventory")
          ? JSON.stringify({
              rows: [{ vin: VALID_VIN_1, year: 2018, make: "Honda", model: "Civic", stock: "S1" }],
            })
          : JSON.stringify({
              rows: [
                { vin: VALID_VIN_2, year: 2019, make: "Toyota", model: "Corolla", stock: "S2" },
              ],
            });

        return Effect.succeed({
          status: 200,
          finalUrl: req.url,
          headers: { "content-type": "application/json; charset=utf-8" },
          body,
          bytes: Buffer.byteLength(body, "utf8"),
        });
      },
    });

    const mem = createMemoryRecordingBucket();

    const runner = createUnifiedEngineChunkRunner({
      registered: registerEngineSource(def),
      bucket: mem.bucket,
      transports: createEngineTransportRegistry({ proxyAdapter: makeMockAdapter() }),
      loadPriorRun: () => Effect.succeed(EMPTY_PRIOR_RUN),
      now: () => 1_767_000_000_000,
      sleep: () => Effect.void,
      recording: { isolateBudget: budget },
    });

    // 1. Recording omitted -> zero R2 recording writes.
    const r1 = await Effect.runPromise(
      runner.runChunk({ source: "pickers", day: DAY, runId: "run-off" }),
    );

    expect(r1.status).toBe("complete");
    expect(r1.vehicles).toHaveLength(2);
    expect(mem.recordingKeys()).toEqual([]);

    // 2. Recording explicitly disabled -> zero R2 recording writes.
    const r2 = await Effect.runPromise(
      runner.runChunk({
        source: "pickers",
        day: DAY,
        runId: "run-disabled",
        recording: { enabled: false, chunkSeq: 1 },
      }),
    );

    expect(r2.status).toBe("complete");
    expect(mem.recordingKeys()).toEqual([]);

    // 3. Smoke run with recording enabled -> skipped (matches legacy container server).
    const r3 = await Effect.runPromise(
      runner.runChunk({
        source: "pickers",
        day: DAY,
        runId: "run-smoke",
        smoke: true,
        recording: { enabled: true, chunkSeq: 1 },
      }),
    );

    expect(r3.status).toBe("complete");
    expect(mem.recordingKeys()).toEqual([]);
    expect(budget.inUseBytes()).toBe(0);
  });

  test("records GET + POST proxy pages and round-trips cleanly through replayRecordedRun", async () => {
    const def = createTwoPageProxySource();
    const mem = createMemoryRecordingBucket();
    const budget = createIsolateRecordingBudget();

    const proxyAdapter: TransportAdapter = {
      kind: "proxy",
      name: "remote-proxy",
      send: (req) => {
        const body = req.url.endsWith("/inventory")
          ? JSON.stringify({
              rows: [{ vin: VALID_VIN_1, year: 2018, make: "Honda", model: "Civic", stock: "S1" }],
            })
          : JSON.stringify({
              rows: [
                { vin: VALID_VIN_2, year: 2019, make: "Toyota", model: "Corolla", stock: "S2" },
              ],
            });

        return Effect.succeed({
          status: 200,
          finalUrl: req.url,
          headers: {
            "content-type": "application/json; charset=utf-8",
            "cf-cache-status": "MISS",
            age: "7",
            "set-cookie": "session=secret-cookie; HttpOnly",
            authorization: "Bearer should-strip",
          },
          body,
          bytes: Buffer.byteLength(body, "utf8"),
        });
      },
    };

    const runner = createUnifiedEngineChunkRunner({
      registered: registerEngineSource(def),
      bucket: mem.bucket,
      transports: createEngineTransportRegistry({ proxyAdapter }),
      loadPriorRun: () => Effect.succeed(EMPTY_PRIOR_RUN),
      now: () => 1_767_000_000_000,
      sleep: () => Effect.void,
      recording: { isolateBudget: budget },
    });

    const liveRes = await Effect.runPromise(
      runner.runChunk({
        source: "pickers",
        day: DAY,
        runId: "cf-pickers-rec-1",
        recording: { enabled: true, chunkSeq: 1 },
      }),
    );

    expect(liveRes.status).toBe("complete");
    expect(liveRes.vehicles).toHaveLength(2);
    expect(budget.inUseBytes()).toBe(0);

    const expectedKey = "recordings/v1/2026-12-30/pickers/cf-pickers-rec-1/chunk-0001.rec";
    expect(mem.recordingKeys()).toEqual([expectedKey]);

    const stored = mem.store.get(expectedKey);
    expect(stored).toBeDefined();
    expect(stored?.contentType).toBe("application/octet-stream");
    expect(stored?.customMetadata).toEqual({
      source: "pickers",
      day: DAY,
      runId: "cf-pickers-rec-1",
      chunkSeq: "1",
      pages: "2",
      truncatedPages: "0",
    });

    const frames = decodeRecordingBundle(stored?.bytes ?? new Uint8Array());
    expect(frames).toHaveLength(2);
    expect(frames[0]?.header.transport).toBe("http");
    expect(frames[0]?.header.cfCacheStatus).toBe("MISS");
    expect(frames[0]?.header.ageSeconds).toBe(7);
    expect(frames[0]?.header.headers["set-cookie"]).toBeUndefined();
    expect(frames[0]?.header.headers.authorization).toBeUndefined();
    expect(frames[1]?.header.method).toBe("POST");
    expect(frames[1]?.header.requestBody).toBe(
      JSON.stringify({ yard_id: "main", page: 2, make: "TOYOTA" }),
    );

    // Round-trip offline replay using edge/packages/crawlers/src/testing/replay.ts
    const recordedRun = recordedRunFromBundles([stored?.bytes ?? new Uint8Array()]);

    const replayed = await Effect.runPromise(
      replayRecordedRun({
        definition: def,
        recording: recordedRun,
      }),
    );

    expect(replayed.finalOutcome._tag).toBe("Complete");
    expect(replayed.requestsServed).toBe(2);
    expect(replayed.vehicles.map((v) => v.vehicle.vin).sort()).toEqual(
      liveRes.vehicles.map((v) => v.vin).sort(),
    );
  });

  test("records binaryBody (application/pdf) cleanly over remote wire base64 and replays byte-identically", async () => {
    const fakePdfBytes = new Uint8Array([
      0x25,
      0x50,
      0x44,
      0x46,
      0x2d,
      0x31,
      0x2e,
      0x34,
      0x0a,
      0x00,
      0xff,
      0xfe,
      0x80,
      0x91,
      0x20,
      ...new TextEncoder().encode(VALID_VIN_1),
      0x00,
      0xc0,
      0xaf,
    ]);

    const expectedSha = createHash("sha256").update(fakePdfBytes).digest("hex");

    const pdfSource: SourceDefinition<{ readonly vin: string }, undefined> = {
      source: "millerstown",
      yards: { kind: "static", yards: [TEST_YARD] },
      site: {
        baseUrl: "https://pdf.example.test",
        platform: "test-pdf",
        transport: "http",
      },
      start: () => ({
        pages: [
          {
            key: "pdf:1",
            kind: "listing",
            url: "https://pdf.example.test/inventory.pdf",
            expectedMime: "application/pdf",
            yardCode: "main",
          },
        ],
        initialState: undefined,
      }),
      read: (_page, body) => {
        expect(body.rawBytes).toBeDefined();
        expect(
          createHash("sha256")
            .update(body.rawBytes ?? new Uint8Array())
            .digest("hex"),
        ).toBe(expectedSha);

        return {
          cars: [{ yardCode: "main", identityKey: VALID_VIN_1, row: { vin: VALID_VIN_1 } }],
        };
      },
      toVehicle: (row, yard) => {
        const vin = inventoryVinWithCheckDigit(row.vin, "2017");

        if (vin === null) return VehicleResult.rejected("bad-vin", row.vin);

        return VehicleResult.accepted({
          source: "millerstown",
          vin,
          year: 2017,
          make: "Honda",
          model: "Civic",
          stockNumber: "PDF1",
          color: null,
          imageUrl: null,
          availableDate: DAY,
          locationCode: yard.code,
          locationName: yard.name,
          locationCity: yard.city,
          state: yard.stateName,
          stateAbbr: yard.state,
          lat: yard.lat ?? 39.7589,
          lng: yard.lng ?? -84.1916,
          section: null,
          row: null,
          space: null,
          detailsUrl: null,
          partsUrl: null,
          pricesUrl: null,
          engine: null,
          trim: null,
          transmission: null,
        });
      },
    };

    const mem = createMemoryRecordingBucket();

    const remoteHttp = createRemoteEngineFetchAdapter("http", () =>
      Effect.succeed({
        status: 200,
        text: JSON.stringify({
          ok: true,
          status: 200,
          finalUrl: "https://pdf.example.test/inventory.pdf",
          headers: { "content-type": "application/pdf" },
          setCookies: [],
          body: Buffer.from(fakePdfBytes).toString("base64"),
          bodyEncoding: "base64",
          bytes: fakePdfBytes.byteLength,
        }),
      }),
    );

    const runner = createUnifiedEngineChunkRunner({
      registered: registerEngineSource(pdfSource),
      bucket: mem.bucket,
      transports: createEngineTransportRegistry({ httpAdapter: remoteHttp }),
      loadPriorRun: () => Effect.succeed(EMPTY_PRIOR_RUN),
      now: () => 1_767_000_000_000,
      sleep: () => Effect.void,
      recording: { isolateBudget: createIsolateRecordingBudget() },
    });

    const res = await Effect.runPromise(
      runner.runChunk({
        source: "millerstown",
        day: DAY,
        runId: "cf-millerstown-pdf-1",
        recording: { enabled: true, chunkSeq: 1 },
      }),
    );

    expect(res.status).toBe("complete");
    expect(res.vehicles).toHaveLength(1);

    const bundle = mem.store.get(
      "recordings/v1/2026-12-30/millerstown/cf-millerstown-pdf-1/chunk-0001.rec",
    )?.bytes;

    expect(bundle).toBeDefined();

    const frames = decodeRecordingBundle(bundle ?? new Uint8Array());
    expect(frames).toHaveLength(1);
    expect(frames[0]?.header.rawBytes).toBe(fakePdfBytes.byteLength);
    expect(frames[0]?.header.sha256).toBe(expectedSha);
    expect(frames[0]?.header.truncated).toBe(false);
    expect([...(frames[0]?.body ?? [])]).toEqual([...fakePdfBytes]);

    const recordedRun = recordedRunFromBundles([bundle ?? new Uint8Array()]);

    const replayed = await Effect.runPromise(
      replayRecordedRun({ definition: pdfSource, recording: recordedRun }),
    );

    expect(replayed.finalOutcome._tag).toBe("Complete");
    expect(replayed.vehicles).toHaveLength(1);
    expect(replayed.vehicles[0]?.vehicle.vin).toBe(VALID_VIN_1);
  });

  test("records HTTP 307 allowedStatuses challenge + 200 follow-up and replays cleanly", async () => {
    const harrysLike: SourceDefinition<{ readonly vin: string }, undefined> = {
      source: "harrys",
      yards: { kind: "static", yards: [TEST_YARD] },
      site: {
        baseUrl: "https://harrys.example.test",
        platform: "test-307",
        transport: "http",
      },
      start: () => ({
        pages: [
          {
            key: "page:0",
            kind: "listing",
            url: "https://harrys.example.test/inventory",
            expectedMime: "text/html",
            allowedStatuses: [307],
            yardCode: "main",
          },
        ],
        initialState: undefined,
      }),
      read: (page, body) => {
        if (body.status === 307) {
          expect(body.body).toContain("sucuri_challenge");

          return {
            cars: [],
            next: [
              {
                key: `${page.key}:solved`,
                kind: "listing",
                url: "https://harrys.example.test/inventory",
                expectedMime: "text/html",
                allowedStatuses: [307],
                extraHeaders: { Cookie: "sucuri_uid=solved-token" },
                yardCode: "main",
              },
            ],
          };
        }

        expect(body.status).toBe(200);
        expect(body.body).toContain(VALID_VIN_1);

        return {
          cars: [{ yardCode: "main", identityKey: VALID_VIN_1, row: { vin: VALID_VIN_1 } }],
        };
      },
      toVehicle: (row, yard) => {
        const vin = inventoryVinWithCheckDigit(row.vin, "2020");

        if (vin === null) return VehicleResult.rejected("bad-vin", row.vin);

        return VehicleResult.accepted({
          source: "harrys",
          vin,
          year: 2020,
          make: "Honda",
          model: "Civic",
          stockNumber: "H1",
          color: null,
          imageUrl: null,
          availableDate: DAY,
          locationCode: yard.code,
          locationName: yard.name,
          locationCity: yard.city,
          state: yard.stateName,
          stateAbbr: yard.state,
          lat: yard.lat ?? 39.7589,
          lng: yard.lng ?? -84.1916,
          section: null,
          row: null,
          space: null,
          detailsUrl: null,
          partsUrl: null,
          pricesUrl: null,
          engine: null,
          trim: null,
          transmission: null,
        });
      },
    };

    let calls = 0;

    const fetchImpl: FetchLike = async () => {
      calls += 1;

      if (calls === 1) {
        return new Response("<html><script>var sucuri_challenge=1;</script></html>", {
          status: 307,
          headers: {
            "content-type": "text/html; charset=utf-8",
            "set-cookie": "sucuri_secret=do-not-record",
          },
        });
      }

      return new Response(
        `<html><body><table><tr><td>${VALID_VIN_1}</td></tr></table></body></html>`,
        {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        },
      );
    };

    const mem = createMemoryRecordingBucket();

    const runner = createUnifiedEngineChunkRunner({
      registered: registerEngineSource(harrysLike),
      bucket: mem.bucket,
      transports: createEngineTransportRegistry({
        httpAdapter: createHttpTransportAdapter(fetchImpl),
      }),
      loadPriorRun: () => Effect.succeed(EMPTY_PRIOR_RUN),
      now: () => 1_767_000_000_000,
      sleep: () => Effect.void,
      recording: { isolateBudget: createIsolateRecordingBudget() },
    });

    const res = await Effect.runPromise(
      runner.runChunk({
        source: "harrys",
        day: DAY,
        runId: "cf-harrys-307",
        recording: { enabled: true, chunkSeq: 1 },
      }),
    );

    expect(res.status).toBe("complete");
    expect(res.vehicles).toHaveLength(1);

    const bundle = mem.store.get(
      "recordings/v1/2026-12-30/harrys/cf-harrys-307/chunk-0001.rec",
    )?.bytes;

    expect(bundle).toBeDefined();

    const frames = decodeRecordingBundle(bundle ?? new Uint8Array());
    expect(frames).toHaveLength(2);
    expect(frames[0]?.header.status).toBe(307);
    expect(frames[0]?.header.headers["set-cookie"]).toBeUndefined();
    expect(frames[1]?.header.status).toBe(200);

    const recordedRun = recordedRunFromBundles([bundle ?? new Uint8Array()]);

    const replayed = await Effect.runPromise(
      replayRecordedRun({ definition: harrysLike, recording: recordedRun }),
    );

    expect(replayed.finalOutcome._tag).toBe("Complete");
    expect(replayed.requestsServed).toBe(2);
    expect(replayed.vehicles).toHaveLength(1);
  });

  test("records streamBody: true pages (including 503 retry -> 200) and replays cleanly without truncating caller", async () => {
    const streamedSource: SourceDefinition<{ readonly vin: string }, undefined> = {
      source: "paulthin",
      yards: { kind: "static", yards: [TEST_YARD] },
      site: {
        baseUrl: "https://paulthin.example.test",
        platform: "test-stream",
        transport: "http",
      },
      start: () => ({
        pages: [
          {
            key: "stream:1",
            kind: "listing",
            url: "https://paulthin.example.test/VehicleDealerSearch",
            method: "POST",
            contentType: "application/x-www-form-urlencoded",
            body: "hdnChangeDisplay=card",
            expectedMime: "text/html",
            streamBody: true,
            yardCode: "main",
          },
        ],
        initialState: undefined,
      }),
      read: async (_page, body) => {
        let html = "";

        if (body.stream !== undefined) {
          await body.stream.forEachTextChunk((chunk) => {
            html += chunk;
          });
        } else {
          html = body.body;
        }

        expect(html).toContain(VALID_VIN_1);

        return {
          cars: [{ yardCode: "main", identityKey: VALID_VIN_1, row: { vin: VALID_VIN_1 } }],
        };
      },
      toVehicle: (row, yard) => {
        const vin = inventoryVinWithCheckDigit(row.vin, "2021");

        if (vin === null) return VehicleResult.rejected("bad-vin", row.vin);

        return VehicleResult.accepted({
          source: "paulthin",
          vin,
          year: 2021,
          make: "Honda",
          model: "Civic",
          stockNumber: "P1",
          color: null,
          imageUrl: null,
          availableDate: DAY,
          locationCode: yard.code,
          locationName: yard.name,
          locationCity: yard.city,
          state: yard.stateName,
          stateAbbr: yard.state,
          lat: yard.lat ?? 39.7589,
          lng: yard.lng ?? -84.1916,
          section: null,
          row: null,
          space: null,
          detailsUrl: null,
          partsUrl: null,
          pricesUrl: null,
          engine: null,
          trim: null,
          transmission: null,
        });
      },
    };

    const htmlPart1 = "<html><body><div class='card'>";
    const htmlPart2 = `<span>${VALID_VIN_1}</span></div></body></html>`;
    let attempts = 0;

    const fetchImpl: FetchLike = async () => {
      attempts += 1;

      if (attempts === 1) {
        return new Response("upstream busy", {
          status: 503,
          headers: { "content-type": "text/plain" },
        });
      }

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(htmlPart1));
          controller.enqueue(new TextEncoder().encode(htmlPart2));
          controller.close();
        },
      });

      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    };

    const mem = createMemoryRecordingBucket();

    const runner = createUnifiedEngineChunkRunner({
      registered: registerEngineSource(streamedSource),
      bucket: mem.bucket,
      transports: createEngineTransportRegistry({
        httpAdapter: createHttpTransportAdapter(fetchImpl),
      }),
      loadPriorRun: () => Effect.succeed(EMPTY_PRIOR_RUN),
      now: () => 1_767_000_000_000,
      sleep: () => Effect.void,
      recording: { isolateBudget: createIsolateRecordingBudget() },
    });

    const res = await Effect.runPromise(
      runner.runChunk({
        source: "paulthin",
        day: DAY,
        runId: "cf-paulthin-stream-1",
        recording: { enabled: true, chunkSeq: 1 },
      }),
    );

    expect(res.status).toBe("complete");
    expect(res.vehicles).toHaveLength(1);

    const bundle = mem.store.get(
      "recordings/v1/2026-12-30/paulthin/cf-paulthin-stream-1/chunk-0001.rec",
    )?.bytes;

    expect(bundle).toBeDefined();

    const frames = decodeRecordingBundle(bundle ?? new Uint8Array());
    expect(frames).toHaveLength(2);
    expect(frames[0]?.header.status).toBe(503);
    expect(frames[0]?.header.truncated).toBe(false);
    expect(frames[1]?.header.status).toBe(200);
    expect(frames[1]?.header.truncated).toBe(false);
    expect(new TextDecoder().decode(frames[1]?.body)).toBe(htmlPart1 + htmlPart2);

    const recordedRun = recordedRunFromBundles([bundle ?? new Uint8Array()]);

    const replayed = await Effect.runPromise(
      replayRecordedRun({ definition: streamedSource, recording: recordedRun }),
    );

    expect(replayed.finalOutcome._tag).toBe("Complete");
    expect(replayed.requestsServed).toBe(2);
    expect(replayed.vehicles).toHaveLength(1);
  });

  test("redacts proxy credentials, URL userinfo, sensitive headers, and sensitive POST fields while capping request bodies at 64 KiB", async () => {
    const proxyUrl = "http://proxyuser:supersecret_country-US_session-abcd1234@rp.evomi.com:1000";
    const mem = createMemoryRecordingBucket();
    const budget = createIsolateRecordingBudget();

    const recorder = createEngineChunkRecorder({
      source: "pickers",
      day: DAY,
      runId: "run-redact",
      chunkSeq: 1,
      isolateBudget: budget,
      proxyUrl,
    });

    const mockAdapter: TransportAdapter = {
      kind: "proxy",
      name: "redact-test",
      send: () =>
        Effect.succeed({
          status: 200,
          finalUrl: "https://alice:pw1234@yard.example.test/final",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer top-secret",
            "proxy-authorization": "Basic c2VjcmV0",
            cookie: "sid=secret",
            "set-cookie": "sid=secret2; HttpOnly",
            "x-api-key": "k-123",
            "x-proxy-echo": `via ${proxyUrl}`,
          },
          body: JSON.stringify({ ok: true }),
          bytes: 11,
        } satisfies TransportRawResponse),
    };

    const wrapped = wrapTransportsWithRecorder(
      createEngineTransportRegistry({ proxyAdapter: mockAdapter }),
      recorder,
      () => 1_767_000_000_000,
    );

    const adapter = wrapped.adapters.get("proxy");
    expect(adapter).toBeDefined();

    if (adapter === undefined) return;

    const controller = new AbortController();

    // 1. JSON POST with sensitive fields + proxy URL leakage in value
    await Effect.runPromise(
      adapter.send({
        url: "https://user:pass123@yard.example.test/api",
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: "req-cookie=secret",
          authorization: "Bearer req-secret",
        },
        body: JSON.stringify({
          make: "HONDA",
          api_key: "secret-key",
          nested: { password: "p1", note: `exit ${proxyUrl}` },
        }),
        timeoutMs: 5_000,
        maxBodyBytes: 1024 * 1024,
        signal: controller.signal,
      }),
    );

    // 2. Form POST with sensitive field
    await Effect.runPromise(
      adapter.send({
        url: "https://yard.example.test/form",
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "make=FORD&access_token=tok123&year=2020",
        timeoutMs: 5_000,
        maxBodyBytes: 1024 * 1024,
        signal: controller.signal,
      }),
    );

    // 3. Oversized POST (> 64 KiB)
    await Effect.runPromise(
      adapter.send({
        url: "https://yard.example.test/bigpost",
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: "a".repeat(ENGINE_RECORDING_MAX_REQUEST_BODY_BYTES + 128),
        timeoutMs: 5_000,
        maxBodyBytes: 1024 * 1024,
        signal: controller.signal,
      }),
    );

    const flush = await Effect.runPromise(recorder.flush(mem.bucket));
    expect(flush.uploaded).toBe(true);
    expect(flush.pages).toBe(3);
    expect(budget.inUseBytes()).toBe(0);

    const bundle = mem.store.get(flush.key)?.bytes ?? new Uint8Array();
    const frames = decodeRecordingBundle(bundle);
    expect(frames).toHaveLength(3);

    const f0 = frames[0]?.header;
    expect(f0?.url).toBe("https://***:***@yard.example.test/api");
    expect(f0?.finalUrl).toBe("https://***:***@yard.example.test/final");
    expect(f0?.headers.authorization).toBeUndefined();
    expect(f0?.headers["proxy-authorization"]).toBeUndefined();
    expect(f0?.headers.cookie).toBeUndefined();
    expect(f0?.headers["set-cookie"]).toBeUndefined();
    expect(f0?.headers["x-api-key"]).toBeUndefined();
    expect(f0?.headers["x-proxy-echo"]).toBe("via [REDACTED_PROXY]");
    expect(f0?.requestBody).not.toContain("secret-key");
    expect(f0?.requestBody).not.toContain("p1");
    expect(f0?.requestBody).not.toContain("supersecret");
    expect(f0?.requestBody).toContain('"[REDACTED]"');
    expect(f0?.requestBody).toContain("[REDACTED_PROXY]");

    const f1 = frames[1]?.header;
    expect(f1?.requestBody).toBe("make=FORD&access_token=%5BREDACTED%5D&year=2020");

    const f2 = frames[2]?.header;
    expect(f2?.requestBodyTruncated).toBe(true);
    expect(f2?.requestBody?.length).toBe(ENGINE_RECORDING_MAX_REQUEST_BODY_BYTES);
  });

  test("enforces per-page, per-chunk, and 10-lane isolate memory caps and always releases budget", async () => {
    expect(ENGINE_RECORDING_MAX_PAGE_RAW_BYTES).toBe(4 * 1024 * 1024);
    expect(ENGINE_RECORDING_MAX_BUNDLE_COMPRESSED_BYTES).toBe(4 * 1024 * 1024);
    expect(ENGINE_RECORDING_MAX_ISOLATE_COMPRESSED_BYTES).toBe(16 * 1024 * 1024);

    // Simulate 10 concurrent lanes sharing a tight 256 KiB isolate cap with 64 KiB per-chunk caps.
    const isolateCap = 256 * 1024;
    const chunkCap = 64 * 1024;
    const pageRawCap = 48 * 1024;
    const budget = createIsolateRecordingBudget(isolateCap);
    const mem = createMemoryRecordingBucket();
    let maxObservedInUse = 0;

    const recorders = Array.from({ length: 10 }, (_, idx) =>
      createEngineChunkRecorder({
        source: "joliet",
        day: DAY,
        runId: `lane-${idx + 1}`,
        chunkSeq: 1,
        maxPageRawBytes: pageRawCap,
        maxBundleCompressedBytes: chunkCap,
        isolateBudget: budget,
      }),
    );

    const controller = new AbortController();

    for (let lane = 0; lane < 10; lane += 1) {
      const rec = recorders[lane];

      if (rec === undefined) continue;

      for (let page = 0; page < 3; page += 1) {
        const blob = makeIncompressibleBytes(lane * 10 + page + 1, 56 * 1024);

        rec.recordPage({
          transport: "http",
          request: {
            url: `https://yard.example.test/lane-${lane}/page-${page}`,
            method: "GET",
            headers: {},
            timeoutMs: 5_000,
            maxBodyBytes: 1024 * 1024,
            signal: controller.signal,
          },
          response: {
            status: 200,
            finalUrl: `https://yard.example.test/lane-${lane}/page-${page}`,
            headers: { "content-type": "application/octet-stream" },
            body: "",
            rawBytes: blob,
            bytes: blob.byteLength,
          },
          fetchedAt: 1_767_000_000_000,
          bodyBytes: blob,
          truncated: false,
        });

        const current = budget.inUseBytes();

        if (current > maxObservedInUse) maxObservedInUse = current;
      }
    }

    expect(maxObservedInUse).toBeGreaterThan(0);
    expect(maxObservedInUse).toBeLessThanOrEqual(isolateCap);

    // Flush all 10 lanes and confirm every bundle respects chunkCap and isolate budget returns to 0.
    for (const rec of recorders) {
      const flushed = await Effect.runPromise(rec.flush(mem.bucket));
      expect(flushed.bundleBytes).toBeLessThanOrEqual(chunkCap);
    }

    expect(budget.inUseBytes()).toBe(0);

    // Verify at least one bundle decoded cleanly and recorded truncated markers cleanly.
    const anyKey = mem.recordingKeys()[0];
    expect(anyKey).toBeDefined();

    if (anyKey !== undefined) {
      const frames = decodeRecordingBundle(mem.store.get(anyKey)?.bytes ?? new Uint8Array());
      expect(frames.length).toBeGreaterThan(0);
      expect(frames.some((f) => f.header.truncated)).toBe(true);
    }
  });

  test("recording R2 failures, timeouts, and fiber interruption are strictly non-fatal and release memory", async () => {
    const def = createTwoPageProxySource();

    const makeAdapter = (): TransportAdapter => ({
      kind: "proxy",
      name: "ok-proxy",
      send: (req) => {
        const body = req.url.endsWith("/inventory")
          ? JSON.stringify({
              rows: [{ vin: VALID_VIN_1, year: 2018, make: "Honda", model: "Civic", stock: "S1" }],
            })
          : JSON.stringify({
              rows: [
                { vin: VALID_VIN_2, year: 2019, make: "Toyota", model: "Corolla", stock: "S2" },
              ],
            });

        return Effect.succeed({
          status: 200,
          finalUrl: req.url,
          headers: { "content-type": "application/json" },
          body,
          bytes: Buffer.byteLength(body, "utf8"),
        });
      },
    });

    // 1. R2 PUT error on recordings/v1/ must not fail crawl or drop vehicles.
    const failingMem = createMemoryRecordingBucket({ failRecordingPut: true });
    const failingBudget = createIsolateRecordingBudget();

    const failingRunner = createUnifiedEngineChunkRunner({
      registered: registerEngineSource(def),
      bucket: failingMem.bucket,
      transports: createEngineTransportRegistry({ proxyAdapter: makeAdapter() }),
      loadPriorRun: () => Effect.succeed(EMPTY_PRIOR_RUN),
      now: () => 1_767_000_000_000,
      sleep: () => Effect.void,
      recording: { isolateBudget: failingBudget },
    });

    const resAfterError = await Effect.runPromise(
      failingRunner.runChunk({
        source: "pickers",
        day: DAY,
        runId: "run-r2-err",
        recording: { enabled: true, chunkSeq: 1 },
      }),
    );

    expect(resAfterError.status).toBe("complete");
    expect(resAfterError.vehicles).toHaveLength(2);
    expect(failingBudget.inUseBytes()).toBe(0);

    // 2. Hanging R2 PUT must time out cleanly and still return full vehicles.
    const hangingMem = createMemoryRecordingBucket({ hangRecordingPut: true });
    const hangingBudget = createIsolateRecordingBudget();

    const hangingRunner = createUnifiedEngineChunkRunner({
      registered: registerEngineSource(def),
      bucket: hangingMem.bucket,
      transports: createEngineTransportRegistry({ proxyAdapter: makeAdapter() }),
      loadPriorRun: () => Effect.succeed(EMPTY_PRIOR_RUN),
      now: () => 1_767_000_000_000,
      sleep: () => Effect.void,
      recording: { isolateBudget: hangingBudget, uploadTimeoutMs: 50 },
    });

    const startedAt = Date.now();

    const resAfterTimeout = await Effect.runPromise(
      hangingRunner.runChunk({
        source: "pickers",
        day: DAY,
        runId: "run-r2-hang",
        recording: { enabled: true, chunkSeq: 1 },
      }),
    );

    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(resAfterTimeout.status).toBe("complete");
    expect(resAfterTimeout.vehicles).toHaveLength(2);
    expect(hangingBudget.inUseBytes()).toBe(0);

    // 3. Interrupting an in-flight chunk releases isolate budget synchronously without uploading.
    const intMem = createMemoryRecordingBucket();
    const intBudget = createIsolateRecordingBudget();
    let secondPageRequested = false;

    const stallingAdapter: TransportAdapter = {
      kind: "proxy",
      name: "stall-p2",
      send: (req) => {
        if (req.url.endsWith("/inventory")) {
          const body = JSON.stringify({
            rows: [{ vin: VALID_VIN_1, year: 2018, make: "Honda", model: "Civic", stock: "S1" }],
          });

          return Effect.succeed({
            status: 200,
            finalUrl: req.url,
            headers: { "content-type": "application/json" },
            body,
            bytes: Buffer.byteLength(body, "utf8"),
          });
        }

        secondPageRequested = true;

        return Effect.never;
      },
    };

    const intRunner = createUnifiedEngineChunkRunner({
      registered: registerEngineSource(def),
      bucket: intMem.bucket,
      transports: createEngineTransportRegistry({ proxyAdapter: stallingAdapter }),
      loadPriorRun: () => Effect.succeed(EMPTY_PRIOR_RUN),
      now: () => 1_767_000_000_000,
      sleep: () => Effect.void,
      recording: { isolateBudget: intBudget },
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          intRunner.runChunk({
            source: "pickers",
            day: DAY,
            runId: "run-interrupt",
            recording: { enabled: true, chunkSeq: 1 },
          }),
        );

        while (!secondPageRequested) {
          yield* Effect.sleep(5);
        }

        expect(intBudget.inUseBytes()).toBeGreaterThan(0);
        yield* Fiber.interrupt(fiber);
      }),
    );

    expect(intBudget.inUseBytes()).toBe(0);
    expect(intMem.recordingKeys()).toEqual([]);
  });

  test("oversized streamBody delivers full text to caller while capping and marking recording truncated, and zero-page warmup skips R2 PUT", async () => {
    const bigHtml = `<html><body>${"X".repeat(6000)}${VALID_VIN_1}</body></html>`;
    let callerReceivedLength = 0;

    const streamedSource: SourceDefinition<{ readonly vin: string }, undefined> = {
      source: "paulthin",
      yards: { kind: "static", yards: [TEST_YARD] },
      site: {
        baseUrl: "https://paulthin.example.test",
        platform: "test-stream-cap",
        transport: "http",
      },
      start: () => ({
        pages: [
          {
            key: "stream:big",
            kind: "listing",
            url: "https://paulthin.example.test/big",
            expectedMime: "text/html",
            streamBody: true,
            yardCode: "main",
          },
        ],
        initialState: undefined,
      }),
      read: async (_page, body) => {
        let html = "";

        if (body.stream !== undefined) {
          await body.stream.forEachTextChunk((chunk) => {
            html += chunk;
          });
        } else {
          html = body.body;
        }

        callerReceivedLength = html.length;

        return {
          cars: [{ yardCode: "main", identityKey: VALID_VIN_1, row: { vin: VALID_VIN_1 } }],
        };
      },
      toVehicle: (row, yard) => {
        const vin = inventoryVinWithCheckDigit(row.vin, "2021");

        if (vin === null) return VehicleResult.rejected("bad-vin", row.vin);

        return VehicleResult.accepted({
          source: "paulthin",
          vin,
          year: 2021,
          make: "Honda",
          model: "Civic",
          stockNumber: "BIG1",
          color: null,
          imageUrl: null,
          availableDate: DAY,
          locationCode: yard.code,
          locationName: yard.name,
          locationCity: yard.city,
          state: yard.stateName,
          stateAbbr: yard.state,
          lat: yard.lat ?? 39.7589,
          lng: yard.lng ?? -84.1916,
          section: null,
          row: null,
          space: null,
          detailsUrl: null,
          partsUrl: null,
          pricesUrl: null,
          engine: null,
          trim: null,
          transmission: null,
        });
      },
    };

    const fetchImpl: FetchLike = async () => {
      const bytes = new TextEncoder().encode(bigHtml);

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes.subarray(0, 2000));
          controller.enqueue(bytes.subarray(2000));
          controller.close();
        },
      });

      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    };

    const mem = createMemoryRecordingBucket();
    const budget = createIsolateRecordingBudget();

    const runner = createUnifiedEngineChunkRunner({
      registered: registerEngineSource(streamedSource),
      bucket: mem.bucket,
      transports: createEngineTransportRegistry({
        httpAdapter: createHttpTransportAdapter(fetchImpl),
      }),
      loadPriorRun: () => Effect.succeed(EMPTY_PRIOR_RUN),
      now: () => 1_767_000_000_000,
      sleep: () => Effect.void,
      recording: { maxPageRawBytes: 1024, isolateBudget: budget },
    });

    const res = await Effect.runPromise(
      runner.runChunk({
        source: "paulthin",
        day: DAY,
        runId: "cf-paulthin-cap",
        recording: { enabled: true, chunkSeq: 1 },
      }),
    );

    expect(res.status).toBe("complete");
    expect(res.vehicles).toHaveLength(1);
    expect(callerReceivedLength).toBe(bigHtml.length);
    expect(budget.inUseBytes()).toBe(0);

    const stored = mem.store.get(
      "recordings/v1/2026-12-30/paulthin/cf-paulthin-cap/chunk-0001.rec",
    );

    const bundle = stored?.bytes;

    expect(bundle).toBeDefined();
    expect(stored?.customMetadata?.truncatedPages).toBe("1");

    const frames = decodeRecordingBundle(bundle ?? new Uint8Array());
    expect(frames).toHaveLength(1);
    expect(frames[0]?.header.truncated).toBe(true);
    expect(frames[0]?.header.rawBytes).toBe(1024);

    // Failed container warmup -> 0 pages fetched -> 0 R2 PUT calls.
    const warmupMem = createMemoryRecordingBucket();
    const proxySource = createTwoPageProxySource();

    const warmupRunner = createUnifiedEngineChunkRunner({
      registered: registerEngineSource(proxySource),
      bucket: warmupMem.bucket,
      transports: createEngineTransportRegistry(),
      warmContainer: () => Effect.succeed({ status: 503, text: "cold" }),
      loadPriorRun: () => Effect.succeed(EMPTY_PRIOR_RUN),
      recording: { isolateBudget: budget },
    });

    const warmupRes = await Effect.runPromise(
      warmupRunner.runChunk({
        source: "pickers",
        day: DAY,
        runId: "cf-pickers-warmup-fail",
        recording: { enabled: true, chunkSeq: 1 },
      }),
    );

    expect(warmupRes.status).toBe("paused");
    expect(warmupMem.recordingKeys()).toEqual([]);
  });

  test("multi-chunk run writes chunk-0001.rec and chunk-0002.rec and replays together cleanly", async () => {
    const base = createTwoPageProxySource();

    const multiChunkDef: SourceDefinition<TestRow, undefined> = {
      ...base,
      site: {
        ...base.site,
        limits: {
          maxPagesPerChunk: { value: 1, reason: "Force 2 chunks for multi-chunk recording test." },
        },
      },
    };

    const proxyAdapter: TransportAdapter = {
      kind: "proxy",
      name: "multi-chunk-proxy",
      send: (req) => {
        const body = req.url.endsWith("/inventory")
          ? JSON.stringify({
              rows: [{ vin: VALID_VIN_1, year: 2018, make: "Honda", model: "Civic", stock: "S1" }],
            })
          : JSON.stringify({
              rows: [
                { vin: VALID_VIN_2, year: 2019, make: "Toyota", model: "Corolla", stock: "S2" },
              ],
            });

        return Effect.succeed({
          status: 200,
          finalUrl: req.url,
          headers: { "content-type": "application/json" },
          body,
          bytes: Buffer.byteLength(body, "utf8"),
        });
      },
    };

    const mem = createMemoryRecordingBucket();
    const budget = createIsolateRecordingBudget();

    const runner = createUnifiedEngineChunkRunner({
      registered: registerEngineSource(multiChunkDef),
      bucket: mem.bucket,
      transports: createEngineTransportRegistry({ proxyAdapter }),
      loadPriorRun: () => Effect.succeed(EMPTY_PRIOR_RUN),
      now: () => 1_767_000_000_000,
      sleep: () => Effect.void,
      recording: { isolateBudget: budget },
    });

    const chunk1 = await Effect.runPromise(
      runner.runChunk({
        source: "pickers",
        day: DAY,
        runId: "cf-pickers-multi",
        recording: { enabled: true, chunkSeq: 1 },
      }),
    );

    expect(chunk1.status).toBe("paused");
    expect(budget.inUseBytes()).toBe(0);

    const chunk2 = await Effect.runPromise(
      runner.runChunk({
        source: "pickers",
        day: DAY,
        runId: "cf-pickers-multi",
        cursor: chunk1.cursor,
        recording: { enabled: true, chunkSeq: 2 },
      }),
    );

    expect(chunk2.status).toBe("complete");
    expect(chunk2.vehicles).toHaveLength(2);
    expect(budget.inUseBytes()).toBe(0);

    const keys = mem.recordingKeys();
    expect(keys).toEqual([
      "recordings/v1/2026-12-30/pickers/cf-pickers-multi/chunk-0001.rec",
      "recordings/v1/2026-12-30/pickers/cf-pickers-multi/chunk-0002.rec",
    ]);

    const b1 = mem.store.get(keys[0] ?? "")?.bytes ?? new Uint8Array();
    const b2 = mem.store.get(keys[1] ?? "")?.bytes ?? new Uint8Array();
    const recordedRun = recordedRunFromBundles([b1, b2]);

    const replayed = await Effect.runPromise(
      replayRecordedRun({ definition: multiChunkDef, recording: recordedRun }),
    );

    expect(replayed.finalOutcome._tag).toBe("Complete");
    expect(replayed.chunksExecuted).toBe(2);
    expect(replayed.vehicles.map((v) => v.vehicle.vin).sort()).toEqual([VALID_VIN_1, VALID_VIN_2]);
  });

  test("caps >4 MiB text bodies via TextEncoder.encodeInto on valid UTF-8 boundaries and logs truncatedPages metadata", async () => {
    // Place a 4-byte emoji ("🚗") straddling the exact 4 MiB boundary (bytes 4 MiB - 2 .. 4 MiB + 1).
    const prefixLen = ENGINE_RECORDING_MAX_PAGE_RAW_BYTES - 2;
    const largeBody = `${"A".repeat(prefixLen)}🚗${"B".repeat(32_768)}`;
    const mem = createMemoryRecordingBucket();
    const budget = createIsolateRecordingBudget();

    const recorder = createEngineChunkRecorder({
      source: "pickers",
      day: DAY,
      runId: "run-large-text",
      chunkSeq: 1,
      isolateBudget: budget,
    });

    const mockAdapter: TransportAdapter = {
      kind: "http",
      name: "large-text-test",
      send: () =>
        Effect.succeed({
          status: 200,
          finalUrl: "https://yard.example.test/large.html",
          headers: { "content-type": "text/html; charset=utf-8" },
          body: largeBody,
          bytes: largeBody.length,
        } satisfies TransportRawResponse),
    };

    const wrapped = wrapTransportsWithRecorder(
      createEngineTransportRegistry({ httpAdapter: mockAdapter }),
      recorder,
      () => 1_767_000_000_000,
    );

    const adapter = wrapped.adapters.get("http");
    expect(adapter).toBeDefined();

    if (adapter === undefined) return;

    const warnings: string[] = [];

    const captureLogger = Logger.make(({ logLevel, message }) => {
      if (logLevel === "Warn") warnings.push(String(message));
    });

    let maxEncodeArgLength = 0;
    let maxEncodeIntoDestBytes = 0;
    let encodeIntoCalls = 0;

    const encodeSpy = spyOn(TextEncoder.prototype, "encode");
    const encodeIntoSpy = spyOn(TextEncoder.prototype, "encodeInto");

    try {
      const controller = new AbortController();

      await Effect.runPromise(
        adapter.send({
          url: "https://yard.example.test/large.html",
          method: "GET",
          headers: {},
          timeoutMs: 5_000,
          maxBodyBytes: 8 * 1024 * 1024,
          signal: controller.signal,
        }),
      );

      for (const call of encodeSpy.mock.calls) {
        const arg = call[0];

        if (Schema.is(Schema.String)(arg) && arg.length > maxEncodeArgLength) {
          maxEncodeArgLength = arg.length;
        }
      }

      for (const call of encodeIntoSpy.mock.calls) {
        encodeIntoCalls += 1;
        const dest = call[1];

        if (dest instanceof Uint8Array && dest.byteLength > maxEncodeIntoDestBytes) {
          maxEncodeIntoDestBytes = dest.byteLength;
        }
      }
    } finally {
      encodeSpy.mockRestore();
      encodeIntoSpy.mockRestore();
    }

    // Must never call TextEncoder.encode() on the >4 MiB text body, and encodeInto buffer stays <= 4 MiB.
    expect(encodeIntoCalls).toBeGreaterThan(0);
    expect(maxEncodeArgLength).toBeLessThan(10_000);
    expect(maxEncodeIntoDestBytes).toBeLessThanOrEqual(ENGINE_RECORDING_MAX_PAGE_RAW_BYTES);

    const flush = await Effect.runPromise(
      recorder.flush(mem.bucket).pipe(Effect.provide(Logger.layer([captureLogger]))),
    );

    expect(flush.uploaded).toBe(true);
    expect(flush.pages).toBe(1);
    expect(flush.truncatedPages).toBe(1);
    expect(budget.inUseBytes()).toBe(0);

    const stored = mem.store.get(flush.key);
    expect(stored).toBeDefined();
    expect(stored?.customMetadata?.truncatedPages).toBe("1");
    expect(warnings.some((w) => w.includes("truncated"))).toBe(true);

    const frames = decodeRecordingBundle(stored?.bytes ?? new Uint8Array());
    expect(frames).toHaveLength(1);
    expect(frames[0]?.header.truncated).toBe(true);
    // Straddling 4-byte emoji is excluded cleanly so valid UTF-8 boundary is preserved.
    expect(frames[0]?.header.rawBytes).toBe(prefixLen);
    expect(() =>
      new TextDecoder("utf-8", { fatal: true }).decode(frames[0]?.body ?? new Uint8Array()),
    ).not.toThrow();

    // Also verify streamed multi-byte boundary handling preserves valid UTF-8 and marks truncated.
    const streamMem = createMemoryRecordingBucket();
    const streamBudget = createIsolateRecordingBudget();

    const streamRecorder = createEngineChunkRecorder({
      source: "paulthin",
      day: DAY,
      runId: "run-stream-utf8",
      chunkSeq: 1,
      maxPageRawBytes: 10,
      isolateBudget: streamBudget,
    });

    const streamAdapter: TransportAdapter = {
      kind: "http",
      name: "stream-utf8",
      send: () =>
        Effect.succeed({
          status: 200,
          finalUrl: "https://yard.example.test/stream",
          headers: { "content-type": "text/html; charset=utf-8" },
          body: "",
          bytes: 0,
          bodyStream: {
            readTextChunks: async (onChunk) => {
              onChunk("123456789");
              onChunk("é");
              onChunk("x");

              return 12;
            },
            cancel: async () => undefined,
          },
        } satisfies TransportRawResponse),
    };

    const wrappedStream = wrapTransportsWithRecorder(
      createEngineTransportRegistry({ httpAdapter: streamAdapter }),
      streamRecorder,
      () => 1_767_000_000_000,
    );

    const sAdapter = wrappedStream.adapters.get("http");
    expect(sAdapter).toBeDefined();

    if (sAdapter === undefined) return;

    const controller = new AbortController();

    const streamResp = await Effect.runPromise(
      sAdapter.send({
        url: "https://yard.example.test/stream",
        method: "GET",
        headers: {},
        timeoutMs: 5_000,
        maxBodyBytes: 1024,
        signal: controller.signal,
      }),
    );

    let received = "";
    await streamResp.bodyStream?.readTextChunks((c) => {
      received += c;
    });
    expect(received).toBe("123456789éx");

    const streamFlush = await Effect.runPromise(streamRecorder.flush(streamMem.bucket));
    expect(streamFlush.uploaded).toBe(true);
    expect(streamFlush.truncatedPages).toBe(1);
    expect(streamBudget.inUseBytes()).toBe(0);

    const streamStored = streamMem.store.get(streamFlush.key);
    expect(streamStored?.customMetadata?.truncatedPages).toBe("1");

    const streamFrames = decodeRecordingBundle(streamStored?.bytes ?? new Uint8Array());
    expect(streamFrames).toHaveLength(1);
    expect(streamFrames[0]?.header.truncated).toBe(true);
    expect(streamFrames[0]?.header.rawBytes).toBe(9);
    expect(
      new TextDecoder("utf-8", { fatal: true }).decode(streamFrames[0]?.body ?? new Uint8Array()),
    ).toBe("123456789");
  });

  test("interrupting mid-upload during hung R2 put exits immediately without waiting for timeout, releases budget, and self-interrupted put never fails crawl chunk", async () => {
    const def = createTwoPageProxySource();

    const makeAdapter = (): TransportAdapter => ({
      kind: "proxy",
      name: "ok-proxy",
      send: (req) => {
        const body = req.url.endsWith("/inventory")
          ? JSON.stringify({
              rows: [{ vin: VALID_VIN_1, year: 2018, make: "Honda", model: "Civic", stock: "S1" }],
            })
          : JSON.stringify({
              rows: [
                { vin: VALID_VIN_2, year: 2019, make: "Toyota", model: "Corolla", stock: "S2" },
              ],
            });

        return Effect.succeed({
          status: 200,
          finalUrl: req.url,
          headers: { "content-type": "application/json" },
          body,
          bytes: Buffer.byteLength(body, "utf8"),
        });
      },
    });

    // 1. Interrupting a fiber mid-upload with a 10s upload timeout must exit quickly (not wait 10s) and release isolate budget to 0.
    let putStarted = false;
    const hungBudget = createIsolateRecordingBudget();

    const hungMem = createMemoryRecordingBucket({
      hangRecordingPut: true,
      onRecordingPutStart: () => {
        putStarted = true;
      },
    });

    const hungRunner = createUnifiedEngineChunkRunner({
      registered: registerEngineSource(def),
      bucket: hungMem.bucket,
      transports: createEngineTransportRegistry({ proxyAdapter: makeAdapter() }),
      loadPriorRun: () => Effect.succeed(EMPTY_PRIOR_RUN),
      now: () => 1_767_000_000_000,
      sleep: () => Effect.void,
      recording: { isolateBudget: hungBudget, uploadTimeoutMs: 10_000 },
    });

    const warnings: string[] = [];

    const captureLogger = Logger.make(({ logLevel, message }) => {
      if (logLevel === "Warn") warnings.push(String(message));
    });

    const startedAt = Date.now();

    const fiberExit = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          hungRunner.runChunk({
            source: "pickers",
            day: DAY,
            runId: "run-interrupt-mid-put",
            recording: { enabled: true, chunkSeq: 1 },
          }),
        );

        while (!putStarted) {
          yield* Effect.sleep(5);
        }

        expect(hungBudget.inUseBytes()).toBeGreaterThan(0);
        yield* Fiber.interrupt(fiber);

        return yield* Fiber.await(fiber);
      }).pipe(Effect.provide(Logger.layer([captureLogger]))),
    );

    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(Exit.isFailure(fiberExit) && Cause.hasInterruptsOnly(fiberExit.cause)).toBe(true);
    expect(hungBudget.inUseBytes()).toBe(0);
    expect(hungMem.recordingKeys()).toEqual([]);

    // 2. An internally interrupted R2 put must NEVER fail a completed crawl chunk and must log a warning + release budget.
    const selfIntBudget = createIsolateRecordingBudget();
    const selfIntMem = createMemoryRecordingBucket({ interruptRecordingPut: true });
    const selfIntWarnings: string[] = [];

    const selfIntLogger = Logger.make(({ logLevel, message }) => {
      if (logLevel === "Warn") selfIntWarnings.push(String(message));
    });

    const selfIntRunner = createUnifiedEngineChunkRunner({
      registered: registerEngineSource(def),
      bucket: selfIntMem.bucket,
      transports: createEngineTransportRegistry({ proxyAdapter: makeAdapter() }),
      loadPriorRun: () => Effect.succeed(EMPTY_PRIOR_RUN),
      now: () => 1_767_000_000_000,
      sleep: () => Effect.void,
      recording: { isolateBudget: selfIntBudget, uploadTimeoutMs: 10_000 },
    });

    const completedAfterInt = await Effect.runPromise(
      selfIntRunner
        .runChunk({
          source: "pickers",
          day: DAY,
          runId: "run-self-int-put",
          recording: { enabled: true, chunkSeq: 1 },
        })
        .pipe(Effect.provide(Logger.layer([selfIntLogger]))),
    );

    expect(completedAfterInt.status).toBe("complete");
    expect(completedAfterInt.vehicles).toHaveLength(2);
    expect(selfIntBudget.inUseBytes()).toBe(0);
    expect(selfIntWarnings.some((w) => w.includes("Interrupted"))).toBe(true);

    // 3. Unexpected error inside recordPage is caught non-fatally and logged on flush.
    const errWarnings: string[] = [];

    const errLogger = Logger.make(({ logLevel, message }) => {
      if (logLevel === "Warn") errWarnings.push(String(message));
    });

    const throwingBudget: IsolateRecordingBudget = {
      maxBytes: 1024,
      inUseBytes: () => 0,
      tryReserve: () => {
        throw new Error("Simulated budget reserve defect");
      },
      release: () => undefined,
    };

    const errRecorder = createEngineChunkRecorder({
      source: "pickers",
      day: DAY,
      runId: "run-capture-err",
      chunkSeq: 1,
      isolateBudget: throwingBudget,
    });

    const controller = new AbortController();

    expect(() =>
      errRecorder.recordPage({
        transport: "http",
        request: {
          url: "https://yard.example.test/page",
          method: "GET",
          headers: {},
          timeoutMs: 5_000,
          maxBodyBytes: 1024,
          signal: controller.signal,
        },
        response: {
          status: 200,
          finalUrl: "https://yard.example.test/page",
          headers: { "content-type": "text/html" },
          body: "<html>ok</html>",
          bytes: 15,
        },
        fetchedAt: 1_767_000_000_000,
        bodyBytes: new TextEncoder().encode("<html>ok</html>"),
        truncated: false,
      }),
    ).not.toThrow();

    const errFlush = await Effect.runPromise(
      errRecorder
        .flush(createMemoryRecordingBucket().bucket)
        .pipe(Effect.provide(Logger.layer([errLogger]))),
    );

    expect(errFlush.uploaded).toBe(false);
    expect(errFlush.captureErrors).toBe(1);
    expect(errWarnings.some((w) => w.includes("capture errors"))).toBe(true);
  });
});
