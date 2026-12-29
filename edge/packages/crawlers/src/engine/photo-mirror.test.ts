import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "./brand.ts";
import { ENGINE_LIMITS } from "./limits.ts";
import {
  createInMemoryPhotoMirror,
  createRemoteR2PhotoMirror,
  type EnginePhotoMirror,
} from "./photo-mirror.ts";
import { EngineProgress, type EngineCursorEnvelope } from "./progress.ts";
import {
  PageBody,
  VehicleResult,
  YardService,
  documentedOverride,
  type CensusVehicle,
  type IngestionDay,
  type SourceDefinition,
  type TransportKind,
  type YardDefinition,
} from "./public.ts";
import { ChunkRunOutcome, runEngineChunk } from "./runner.ts";
import {
  createHttpTransportAdapter,
  type TransportAdapter,
  type TransportRegistry,
} from "./transport.ts";
import {
  createInMemoryPartStore,
  replayRecordedRun,
  type RecordedRun,
  type ReplayResult,
} from "../testing/replay.ts";

const SAMPLE_JPEG = new Uint8Array([
  0xff,
  0xd8,
  0xff,
  0xe0,
  0x00,
  0x10,
  0x4a,
  0x46,
  0x49,
  0x46,
  ...new Uint8Array(116),
  0xff,
  0xd9,
]);

const SAMPLE_HASH = createHash("sha256").update(SAMPLE_JPEG).digest("hex");
const DAY_MS = 24 * 60 * 60 * 1_000;

const LUBBOCK_YARD: YardDefinition = {
  code: "lubbock",
  name: "Pick Ur Part",
  operator: "Pick Ur Part",
  address: "4125 E Slaton Rd",
  city: "Lubbock",
  state: "TX",
  stateName: "Texas",
  postalCode: "79404",
  lat: 33.520132845259,
  lng: -101.780012462231,
  websiteUrl: "https://vinplus.texnrewards.com/parts/pick-ur-part",
  phone: null,
  email: null,
  service: YardService.resolve("vinplus", "lubbock"),
  initialMinimumCount: 1,
};

interface DemoRow {
  readonly vin: string;
  readonly stock: string;
  readonly rawImageUrl: string;
}

function makeMirrorSource(opts?: {
  readonly leakRawImageInToVehicle?: boolean;
}): SourceDefinition<DemoRow, undefined> {
  return {
    source: "vinplus",
    yards: { kind: "static", yards: [LUBBOCK_YARD] },
    site: {
      baseUrl: "https://lubbock.example",
      platform: "vinplus",
      transport: "http",
    },
    start: () => ({
      pages: [
        {
          key: "listing::lubbock",
          kind: "listing",
          url: "https://lubbock.example/list.json",
          expectedMime: "application/json",
          yardCode: LUBBOCK_YARD.code,
        },
      ],
      initialState: undefined,
    }),
    read: (_page, body) => {
      const text = PageBody.readText(body);
      const token = text.trim();
      const sourceUrl = `https://api.yardsmartapp.com/rails/active_storage/blobs/redirect/${token}/car-1.jpg`;

      return {
        cars: [
          {
            yardCode: LUBBOCK_YARD.code,
            identityKey: "000000000847",
            row: {
              vin: "1FMCU03165DA08377",
              stock: "000000000847",
              rawImageUrl: sourceUrl,
            },
            photoMirror: {
              sourceUrl,
            },
          },
        ],
      };
    },
    toVehicle: (row, yard) =>
      VehicleResult.accepted({
        source: "vinplus",
        vin: row.vin,
        year: 2005,
        make: "Ford",
        model: "ESCAPE",
        color: null,
        stockNumber: row.stock,
        imageUrl: opts?.leakRawImageInToVehicle === true ? row.rawImageUrl : null,
        availableDate: "2026-12-01",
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
}

function makeRecording(day: IngestionDay, token: string): RecordedRun {
  return {
    source: "vinplus",
    day,
    runId: `run-${day}`,
    pages: [
      {
        envelope: {
          version: 1,
          source: "vinplus",
          day,
          runId: `run-${day}`,
          request: {
            method: "GET",
            url: "https://lubbock.example/list.json",
            requestBody: null,
          },
          response: {
            status: 200,
            finalUrl: "https://lubbock.example/list.json",
            headers: { "content-type": "application/json" },
          },
        },
        bodyText: token,
      },
    ],
  };
}

describe("engine photo mirror lifecycle", () => {
  test("6-month lot simulation: reuses for 3 months (delta 0, 1, 2), re-copies in month 3, and stays alive in R2 every single day", async () => {
    let clockMs = Date.parse("2026-12-01T06:00:00.000Z");

    const mirror = createInMemoryPhotoMirror({
      appOrigin: "https://junkyardindex.com",
      now: () => clockMs,
      retentionDays: 150,
      fetchImpl: async (input) => {
        const url = input instanceof URL ? input.href : input;

        if (url.startsWith("https://api.yardsmartapp.com/")) {
          return new Response(null, {
            status: 302,
            headers: { location: "https://storage.googleapis.com/bucket/car-1.jpg?sig=5min" },
          });
        }

        return new Response(SAMPLE_JPEG, {
          status: 200,
          headers: { "content-type": "image/jpeg" },
        });
      },
    });

    const source = makeMirrorSource();

    const months: readonly {
      readonly day: IngestionDay;
      readonly endDay: IngestionDay;
      readonly expectedMonth: string;
      readonly expectedDownloads: number;
    }[] = [
      { day: "2026-12-01", endDay: "2026-12-31", expectedMonth: "2026-12", expectedDownloads: 1 },
      { day: "2027-01-01", endDay: "2027-01-31", expectedMonth: "2026-12", expectedDownloads: 1 },
      { day: "2027-02-01", endDay: "2027-02-28", expectedMonth: "2026-12", expectedDownloads: 1 },
      { day: "2027-03-01", endDay: "2027-03-31", expectedMonth: "2027-03", expectedDownloads: 2 },
      { day: "2027-04-01", endDay: "2027-04-30", expectedMonth: "2027-03", expectedDownloads: 2 },
      { day: "2027-05-01", endDay: "2027-05-31", expectedMonth: "2027-03", expectedDownloads: 2 },
    ];

    let priorVehicle: CensusVehicle | null = null;
    let totalDaysChecked = 0;

    for (const step of months) {
      clockMs = Date.parse(`${step.day}T06:00:00.000Z`);

      const res: ReplayResult = await Effect.runPromise(
        replayRecordedRun({
          definition: source,
          recording: makeRecording(step.day, `signed-${step.day}`),
          baseTimeMs: clockMs,
          photoMirror: mirror,
          priorState:
            priorVehicle === null
              ? undefined
              : {
                  priorCountsByYard: new Map([[LUBBOCK_YARD.code, 1]]),
                  priorVehiclesByYard: new Map([[LUBBOCK_YARD.code, [priorVehicle]]]),
                },
        }),
      );

      expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
      const published = res.vehicles[0]?.vehicle;
      expect(published).toBeDefined();

      if (published === undefined) return;

      const expectedUrl = `https://junkyardindex.com/api/inventory-photos/m/${step.expectedMonth}/${SAMPLE_HASH}`;
      expect(published.imageUrl).toBe(expectedUrl);
      expect(mirror.downloadCount()).toBe(step.expectedDownloads);

      // Verify the published URL is alive in R2 on EVERY single day of this month
      // (including 2027-04-30..2027-05-31 after the original 2026-12 object has expired at day 150!).
      const startMs = Date.parse(`${step.day}T12:00:00.000Z`);
      const endMs = Date.parse(`${step.endDay}T23:59:59.000Z`);

      for (let t = startMs; t <= endMs; t += DAY_MS) {
        expect(mirror.isAliveInR2(expectedUrl, t)).toBe(true);
        totalDaysChecked += 1;
      }

      priorVehicle = published;
    }

    expect(totalDaysChecked).toBe(182);
    expect(mirror.savedKeys()).toEqual([
      `mirrored-photos/2026-12/${SAMPLE_HASH}`,
      `mirrored-photos/2027-03/${SAMPLE_HASH}`,
    ]);

    // Confirm the original 2026-12 object really did expire after 150 days (in May 2027).
    expect(
      mirror.isAliveInR2(
        `https://junkyardindex.com/api/inventory-photos/m/2026-12/${SAMPLE_HASH}`,
        Date.parse("2027-05-05T12:00:00.000Z"),
      ),
    ).toBe(false);
  });

  test("failed month 3+ re-copy (HTTP 500 and HTTP 404) emits a warning and keeps the old mirrored URL", async () => {
    const oldUrl = `https://junkyardindex.com/api/inventory-photos/m/2026-12/${SAMPLE_HASH}`;

    const priorVehicle: CensusVehicle = {
      source: "vinplus",
      vin: "1FMCU03165DA08377",
      year: 2005,
      make: "Ford",
      model: "ESCAPE",
      color: null,
      stockNumber: "000000000847",
      imageUrl: oldUrl,
      availableDate: "2026-12-01",
      locationCode: LUBBOCK_YARD.code,
      locationName: LUBBOCK_YARD.name,
      locationCity: LUBBOCK_YARD.city,
      state: LUBBOCK_YARD.stateName,
      stateAbbr: LUBBOCK_YARD.state,
      lat: LUBBOCK_YARD.lat ?? 0,
      lng: LUBBOCK_YARD.lng ?? 0,
      section: null,
      row: "1",
      space: null,
      detailsUrl: LUBBOCK_YARD.websiteUrl,
      partsUrl: null,
      pricesUrl: null,
      engine: null,
      trim: null,
      transmission: null,
    };

    for (const status of [500, 404] as const) {
      const failingMirror = createInMemoryPhotoMirror({
        fetchImpl: async () => new Response("upstream error", { status }),
      });

      const res: ReplayResult = await Effect.runPromise(
        replayRecordedRun({
          definition: makeMirrorSource(),
          recording: makeRecording("2027-03-01", "signed-2027-03-01"),
          baseTimeMs: Date.parse("2027-03-01T06:00:00.000Z"),
          photoMirror: failingMirror,
          priorState: {
            priorCountsByYard: new Map([[LUBBOCK_YARD.code, 1]]),
            priorVehiclesByYard: new Map([[LUBBOCK_YARD.code, [priorVehicle]]]),
          },
        }),
      );

      expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
      expect(res.vehicles[0]?.vehicle.imageUrl).toBe(oldUrl);
      expect(res.warnings.length).toBeGreaterThan(0);
    }
  });

  test("failed first copy forces imageUrl to null even if source set a non-null URL, and still publishes the car", async () => {
    const sourceLeakingExpiringUrl = makeMirrorSource({ leakRawImageInToVehicle: true });

    for (const mirror of [
      createInMemoryPhotoMirror({
        fetchImpl: async () => new Response("server error", { status: 500 }),
      }),
      createInMemoryPhotoMirror({
        fetchImpl: async () => new Response("missing", { status: 404 }),
      }),
      {
        preserve: () => Effect.fail(new Error("R2 unavailable")),
      } satisfies EnginePhotoMirror,
    ]) {
      const res: ReplayResult = await Effect.runPromise(
        replayRecordedRun({
          definition: sourceLeakingExpiringUrl,
          recording: makeRecording("2026-12-27", "signed-2026-12-27"),
          baseTimeMs: Date.parse("2026-12-27T06:00:00.000Z"),
          photoMirror: mirror,
        }),
      );

      expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);

      if (ChunkRunOutcome.$is("Complete")(res.finalOutcome)) {
        const outcome = res.finalOutcome.outcomes[0];
        expect(outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)).toBe(
          true,
        );
      }

      expect(res.vehicles).toHaveLength(1);
      expect(res.vehicles[0]?.vehicle.imageUrl).toBeNull();
      expect(res.warnings.length).toBeGreaterThan(0);
    }
  });

  test("createRemoteR2PhotoMirror writes directly to /internal/mirrored-photos/:month/:hash with zero reference endpoint calls", async () => {
    const requestedUrls: string[] = [];
    const stored = new Map<string, Uint8Array>();

    const mirror = createRemoteR2PhotoMirror({
      apiOrigin: "https://api.junkyardindex.internal",
      internalToken: "test-token",
      appOrigin: "https://junkyardindex.com",
      delayFn: async () => {},
      fetchImpl: async (input, init) => {
        const url = input instanceof URL ? input.href : input;
        requestedUrls.push(url);

        if (url.startsWith("https://api.junkyardindex.internal/internal/mirrored-photos/")) {
          const rest = url.slice(
            "https://api.junkyardindex.internal/internal/mirrored-photos/".length,
          );

          stored.set(rest, new Uint8Array(init?.body instanceof Uint8Array ? init.body : []));

          return new Response(null, { status: 204 });
        }

        return new Response(SAMPLE_JPEG, {
          status: 200,
          headers: { "content-type": "image/jpeg" },
        });
      },
    });

    const result = await Effect.runPromise(
      mirror.preserve(
        {
          sourceUrl: "https://api.yardsmartapp.com/rails/active_storage/blobs/redirect/tok/lub.jpg",
        },
        "2026-12",
      ),
    );

    expect(result).toEqual({
      kind: "preserved",
      imageUrl: `https://junkyardindex.com/api/inventory-photos/m/2026-12/${SAMPLE_HASH}`,
    });
    expect(stored.has(`2026-12/${SAMPLE_HASH}`)).toBe(true);
    expect(requestedUrls.some((u) => u.includes("donor-photo-references"))).toBe(false);
  });

  test("failed month 4+ re-copy fails closed to null instead of preserving a potentially expired R2 URL", async () => {
    const oldUrl = `https://junkyardindex.com/api/inventory-photos/m/2026-12/${SAMPLE_HASH}`;

    const priorVehicle: CensusVehicle = {
      source: "vinplus",
      vin: "1FMCU03165DA08377",
      year: 2005,
      make: "Ford",
      model: "ESCAPE",
      color: null,
      stockNumber: "000000000847",
      imageUrl: oldUrl,
      availableDate: "2026-12-01",
      locationCode: LUBBOCK_YARD.code,
      locationName: LUBBOCK_YARD.name,
      locationCity: LUBBOCK_YARD.city,
      state: LUBBOCK_YARD.stateName,
      stateAbbr: LUBBOCK_YARD.state,
      lat: LUBBOCK_YARD.lat ?? 0,
      lng: LUBBOCK_YARD.lng ?? 0,
      section: null,
      row: "1",
      space: null,
      detailsUrl: LUBBOCK_YARD.websiteUrl,
      partsUrl: null,
      pricesUrl: null,
      engine: null,
      trim: null,
      transmission: null,
    };

    const failingMirror = createInMemoryPhotoMirror({
      fetchImpl: async () => new Response("server error", { status: 500 }),
    });

    const res: ReplayResult = await Effect.runPromise(
      replayRecordedRun({
        definition: makeMirrorSource(),
        recording: makeRecording("2027-04-01", "signed-2027-04-01"),
        baseTimeMs: Date.parse("2027-04-01T06:00:00.000Z"),
        photoMirror: failingMirror,
        priorState: {
          priorCountsByYard: new Map([[LUBBOCK_YARD.code, 1]]),
          priorVehiclesByYard: new Map([[LUBBOCK_YARD.code, [priorVehicle]]]),
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.vehicles[0]?.vehicle.imageUrl).toBeNull();
    expect(res.warnings.length).toBeGreaterThan(0);
  });

  test("large first photo copy splits across bounded resumable chunks within chunk budget and respects per-photo timeouts", async () => {
    const TOTAL_CARS = 120;
    const HANGING_INDEX = 37;
    const PHOTO_COST_MS = 10_000;

    const validVinFor = (idx: number): string => {
      const weights = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2] as const;
      const letters = "ABCDEFGHJKLMNPRSTUVWXYZ";
      const values = "12345678123457923456789";
      const prefix8 = "1FAHP3FN";
      const suffix8 = `AW${String(100000 + idx).slice(-6)}`;
      const draft = `${prefix8}0${suffix8}`;
      let sum = 0;

      for (let i = 0; i < 17; i += 1) {
        const ch = draft[i] ?? "0";
        const val = /^\d$/u.test(ch) ? Number(ch) : Number(values[letters.indexOf(ch)]);
        sum += val * (weights[i] ?? 0);
      }

      const rem = sum % 11;

      return `${prefix8}${rem === 10 ? "X" : String(rem)}${suffix8}`;
    };

    const bulkSource: SourceDefinition<DemoRow, undefined> = {
      source: "vinplus",
      yards: { kind: "static", yards: [LUBBOCK_YARD] },
      site: {
        baseUrl: "https://lubbock.example",
        platform: "vinplus",
        transport: "http",
      },
      start: () => ({
        pages: [
          {
            key: "listing::lubbock",
            kind: "listing",
            url: "https://lubbock.example/list.json",
            expectedMime: "application/json",
            yardCode: LUBBOCK_YARD.code,
          },
        ],
        initialState: undefined,
      }),
      read: () => ({
        cars: Array.from({ length: TOTAL_CARS }, (_, idx) => {
          const stock = String(100000000000 + idx);
          const sourceUrl = `https://api.yardsmartapp.com/rails/active_storage/blobs/redirect/tok-${idx}/car-${idx}.jpg`;

          return {
            yardCode: LUBBOCK_YARD.code,
            identityKey: stock,
            row: { vin: validVinFor(idx), stock, rawImageUrl: sourceUrl },
            photoMirror: {
              sourceUrl,
            },
          };
        }),
      }),
      toVehicle: (row, yard) =>
        VehicleResult.accepted({
          source: "vinplus",
          vin: row.vin,
          year: 2015,
          make: "Ford",
          model: "FOCUS",
          color: null,
          stockNumber: row.stock,
          imageUrl: null,
          availableDate: "2026-12-27",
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

    let clockMs = Date.parse("2026-12-27T06:00:00.000Z");
    const chunkElapsed: number[] = [];
    const cursorPendingCounts: number[] = [];
    const seenDownloadUrls = new Map<string, number>();

    const mirror = createInMemoryPhotoMirror({
      appOrigin: "https://junkyardindex.com",
      now: () => clockMs,
      timeoutMs: 40,
      fetchImpl: async (input, init) => {
        const url = input instanceof URL ? input.href : input;
        seenDownloadUrls.set(url, (seenDownloadUrls.get(url) ?? 0) + 1);

        if (url.includes(`/car-${HANGING_INDEX}.jpg`)) {
          return await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              clockMs += PHOTO_COST_MS;
              reject(new Error("aborted"));
            });
          });
        }

        clockMs += PHOTO_COST_MS;

        return new Response(SAMPLE_JPEG, {
          status: 200,
          headers: { "content-type": "image/jpeg" },
        });
      },
    });

    const partStore = createInMemoryPartStore();
    let listRequests = 0;

    const http = createHttpTransportAdapter(async () => {
      listRequests += 1;

      return new Response("bulk", {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const transports: TransportRegistry = {
      adapters: new Map<TransportKind, TransportAdapter>([["http", http]]),
    };

    let cursor: EngineCursorEnvelope | null = null;
    let finalOutcome: ChunkRunOutcome | null = null;
    const warnings: string[] = [];

    for (let chunk = 0; chunk < 30; chunk += 1) {
      const startedAt = clockMs;

      const outcome: ChunkRunOutcome = await Effect.runPromise(
        runEngineChunk({
          definition: bulkSource,
          day: "2026-12-27",
          runId: "bulk-mirror-budget",
          cursor: cursor === null ? null : structuredClone(cursor),
          partStore,
          transports,
          photoMirror: mirror,
          now: () => clockMs,
          sleep: (ms) => Effect.sync(() => void (clockMs += ms)),
          onWarning: (w) => void warnings.push(w),
        }),
      );

      chunkElapsed.push(clockMs - startedAt);

      if (ChunkRunOutcome.$is("Continue")(outcome)) {
        cursor = outcome.cursor;
        const unpacked = await Effect.runPromise(EngineProgress.unpackCursor(cursor, partStore));
        cursorPendingCounts.push(unpacked.pendingPhotoMirrors?.length ?? 0);
        continue;
      }

      finalOutcome = outcome;
      break;
    }

    expect(finalOutcome !== null && ChunkRunOutcome.$is("Complete")(finalOutcome)).toBe(true);

    if (finalOutcome === null || !ChunkRunOutcome.$is("Complete")(finalOutcome)) return;

    // 120 photos at ~10.2s simulated each must split across >= 7 chunks within 180s budget.
    expect(chunkElapsed.length).toBeGreaterThanOrEqual(7);
    expect(listRequests).toBe(1);

    // Every chunk stayed strictly within the chunk wall budget.
    for (const elapsed of chunkElapsed) {
      expect(elapsed).toBeLessThanOrEqual(ENGINE_LIMITS.chunkWorkBudgetMs);
    }

    // Persisted cursor progress shrinks monotonically between chunks.
    expect(cursorPendingCounts.length).toBe(chunkElapsed.length - 1);

    for (let i = 1; i < cursorPendingCounts.length; i += 1) {
      expect(cursorPendingCounts[i] ?? TOTAL_CARS).toBeLessThan(cursorPendingCounts[i - 1] ?? 0);
    }

    // Progress was saved cleanly between chunks: every photo downloaded exactly once.
    expect(mirror.downloadCount()).toBe(TOTAL_CARS);
    expect([...seenDownloadUrls.values()].every((n) => n === 1)).toBe(true);

    const vehicles = (
      await Promise.all(
        finalOutcome.vehicleParts.map((ref) =>
          Effect.runPromise(EngineProgress.readVehiclePart(partStore, ref)),
        ),
      )
    ).flat();

    // All 120 vehicles published: 119 mirrored + 1 timed-out car published with imageUrl: null + warning.
    expect(vehicles).toHaveLength(TOTAL_CARS);

    const mirroredCount = vehicles.filter(
      (e) =>
        e.vehicle.imageUrl ===
        `https://junkyardindex.com/api/inventory-photos/m/2026-12/${SAMPLE_HASH}`,
    ).length;

    expect(mirroredCount).toBe(TOTAL_CARS - 1);

    const hangingCar = vehicles.find(
      (e) => e.vehicle.stockNumber === String(100000000000 + HANGING_INDEX),
    );

    expect(hangingCar?.vehicle.imageUrl).toBeNull();
    expect(warnings.some((w) => w.includes("timed out"))).toBe(true);

    // Also verify fast 0ms photos split across chunks by maxPhotoMirrorsPerChunk (50 + 50 + 20 = 3 chunks),
    // enforce gentle start-to-start spacing, and NEVER replay drained pendingPhotoMirrors when more
    // pages remain in subsequent chunks.
    const bulkWithTrailingPage: SourceDefinition<DemoRow, undefined> = {
      ...bulkSource,
      site: {
        ...bulkSource.site,
        limits: {
          maxPagesPerChunk: documentedOverride(
            1,
            "Force a chunk boundary after pendingPhotoMirrors drains to verify no replay.",
          ),
        },
      },
      start: () => ({
        pages: [
          ...bulkSource.start().pages,
          {
            key: "listing::lubbock-trailing-1",
            kind: "listing",
            url: "https://lubbock.example/trailing-1.json",
            expectedMime: "application/json",
            yardCode: LUBBOCK_YARD.code,
          },
          {
            key: "listing::lubbock-trailing-2",
            kind: "listing",
            url: "https://lubbock.example/trailing-2.json",
            expectedMime: "application/json",
            yardCode: LUBBOCK_YARD.code,
          },
        ],
        initialState: undefined,
      }),
      read: (page, body, ctx) =>
        page.key.startsWith("listing::lubbock-trailing-")
          ? { cars: [], empty: { kind: "confirmed-empty" } }
          : bulkSource.read(page, body, ctx),
    };

    const fastMirror = createInMemoryPhotoMirror({
      appOrigin: "https://junkyardindex.com",
      fetchImpl: async () =>
        new Response(SAMPLE_JPEG, { status: 200, headers: { "content-type": "image/jpeg" } }),
    });

    const fastBaseMs = Date.parse("2026-12-27T06:00:00.000Z");
    const fastChunkClocks: number[] = [];

    const fastRecording: RecordedRun = {
      ...makeRecording("2026-12-27", "bulk"),
      pages: [
        ...makeRecording("2026-12-27", "bulk").pages,
        ...[1, 2].map((n) => ({
          envelope: {
            version: 1 as const,
            source: "vinplus" as const,
            day: "2026-12-27" as const,
            runId: "run-2026-12-27",
            request: {
              method: "GET",
              url: `https://lubbock.example/trailing-${n}.json`,
              requestBody: null,
            },
            response: {
              status: 200,
              finalUrl: `https://lubbock.example/trailing-${n}.json`,
              headers: { "content-type": "application/json" },
            },
          },
          bodyText: "{}",
        })),
      ],
    };

    const fastRes: ReplayResult = await Effect.runPromise(
      replayRecordedRun({
        definition: bulkWithTrailingPage,
        recording: fastRecording,
        baseTimeMs: fastBaseMs,
        photoMirror: fastMirror,
        onBeforeChunk: (_idx, engineClock) => {
          fastChunkClocks.push(engineClock);

          return engineClock;
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(fastRes.finalOutcome)).toBe(true);
    expect(fastRes.chunksExecuted).toBe(4);
    expect(fastRes.vehicles).toHaveLength(TOTAL_CARS);
    expect(fastMirror.downloadCount()).toBe(TOTAL_CARS);
    // Chunk 1 ran 50 fast photos -> 49 inter-photo spacing sleeps of 200ms = 9,800ms elapsed before chunk 2.
    expect((fastChunkClocks[1] ?? fastBaseMs) - fastBaseMs).toBe(
      (ENGINE_LIMITS.maxPhotoMirrorsPerChunk - 1) * ENGINE_LIMITS.photoMirrorSpacingMs,
    );
  });

  test("createRemoteR2PhotoMirror fails fast on permanent 4xx upload errors (1 attempt) and retries only transient 5xx/network errors", async () => {
    for (const status of [400, 401, 403, 413] as const) {
      let putAttempts = 0;
      const delays: number[] = [];

      const mirror = createRemoteR2PhotoMirror({
        apiOrigin: "https://api.junkyardindex.internal",
        internalToken: "test-token",
        appOrigin: "https://junkyardindex.com",
        delayFn: async (ms) => {
          delays.push(ms);
        },
        fetchImpl: async (input) => {
          const url = input instanceof URL ? input.href : input;

          if (url.startsWith("https://api.junkyardindex.internal/internal/mirrored-photos/")) {
            putAttempts += 1;

            return new Response("client error", { status });
          }

          return new Response(SAMPLE_JPEG, {
            status: 200,
            headers: { "content-type": "image/jpeg" },
          });
        },
      });

      const exit = await Effect.runPromiseExit(
        mirror.preserve(
          {
            sourceUrl:
              "https://api.yardsmartapp.com/rails/active_storage/blobs/redirect/tok/lub.jpg",
          },
          "2026-12",
        ),
      );

      expect(exit._tag).toBe("Failure");
      expect(putAttempts).toBe(1);
      expect(delays).toEqual([]);
    }

    // Transient 503 still retries and succeeds on the 3rd attempt.
    let transientPutAttempts = 0;
    const transientDelays: number[] = [];

    const retryMirror = createRemoteR2PhotoMirror({
      apiOrigin: "https://api.junkyardindex.internal",
      internalToken: "test-token",
      appOrigin: "https://junkyardindex.com",
      delayFn: async (ms) => {
        transientDelays.push(ms);
      },
      fetchImpl: async (input) => {
        const url = input instanceof URL ? input.href : input;

        if (url.startsWith("https://api.junkyardindex.internal/internal/mirrored-photos/")) {
          transientPutAttempts += 1;

          return transientPutAttempts < 3
            ? new Response("service unavailable", { status: 503 })
            : new Response(null, { status: 204 });
        }

        return new Response(SAMPLE_JPEG, {
          status: 200,
          headers: { "content-type": "image/jpeg" },
        });
      },
    });

    const ok = await Effect.runPromise(
      retryMirror.preserve(
        {
          sourceUrl: "https://api.yardsmartapp.com/rails/active_storage/blobs/redirect/tok/lub.jpg",
        },
        "2026-12",
      ),
    );

    expect(ok).toEqual({
      kind: "preserved",
      imageUrl: `https://junkyardindex.com/api/inventory-photos/m/2026-12/${SAMPLE_HASH}`,
    });
    expect(transientPutAttempts).toBe(3);
    expect(transientDelays).toEqual([250, 750]);
  });

  test("photo-mirror circuit breaker short-circuits remaining mirrors for a yard after 5 consecutive timeouts", async () => {
    const TOTAL_CARS = 12;

    const validVinFor = (idx: number): string => {
      const weights = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2] as const;
      const letters = "ABCDEFGHJKLMNPRSTUVWXYZ";
      const values = "12345678123457923456789";
      const prefix8 = "1FAHP3FN";
      const suffix8 = `BW${String(300000 + idx).slice(-6)}`;
      const draft = `${prefix8}0${suffix8}`;
      let sum = 0;

      for (let i = 0; i < 17; i += 1) {
        const ch = draft[i] ?? "0";
        const val = /^\d$/u.test(ch) ? Number(ch) : Number(values[letters.indexOf(ch)]);
        sum += val * (weights[i] ?? 0);
      }

      const rem = sum % 11;

      return `${prefix8}${rem === 10 ? "X" : String(rem)}${suffix8}`;
    };

    const hangingSource: SourceDefinition<DemoRow, undefined> = {
      source: "vinplus",
      yards: { kind: "static", yards: [LUBBOCK_YARD] },
      site: {
        baseUrl: "https://lubbock.example",
        platform: "vinplus",
        transport: "http",
      },
      start: () => ({
        pages: [
          {
            key: "listing::lubbock",
            kind: "listing",
            url: "https://lubbock.example/list.json",
            expectedMime: "application/json",
            yardCode: LUBBOCK_YARD.code,
          },
        ],
        initialState: undefined,
      }),
      read: () => ({
        cars: Array.from({ length: TOTAL_CARS }, (_, idx) => {
          const stock = String(200000000000 + idx);
          const sourceUrl = `https://api.yardsmartapp.com/rails/active_storage/blobs/redirect/tok-${idx}/car-${idx}.jpg`;

          return {
            yardCode: LUBBOCK_YARD.code,
            identityKey: stock,
            row: { vin: validVinFor(idx), stock, rawImageUrl: sourceUrl },
            photoMirror: { sourceUrl },
          };
        }),
      }),
      toVehicle: (row, yard) =>
        VehicleResult.accepted({
          source: "vinplus",
          vin: row.vin,
          year: 2016,
          make: "Ford",
          model: "FOCUS",
          color: null,
          stockNumber: row.stock,
          imageUrl: null,
          availableDate: "2026-12-27",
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

    const mirror = createInMemoryPhotoMirror({
      appOrigin: "https://junkyardindex.com",
      timeoutMs: 15,
      fetchImpl: async (_input, init) =>
        await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    });

    const res: ReplayResult = await Effect.runPromise(
      replayRecordedRun({
        definition: hangingSource,
        recording: makeRecording("2026-12-27", "hang"),
        baseTimeMs: Date.parse("2026-12-27T06:00:00.000Z"),
        photoMirror: mirror,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(res.finalOutcome)) {
      const outcome = res.finalOutcome.outcomes[0];
      expect(outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)).toBe(true);
    }

    // Circuit breaker tripped after 5 consecutive timeouts; remaining 7 photos were not fetched.
    expect(mirror.downloadCount()).toBe(ENGINE_LIMITS.photoCircuitBreakerThreshold);
    expect(res.vehicles).toHaveLength(TOTAL_CARS);
    expect(res.vehicles.every((e) => e.vehicle.imageUrl === null)).toBe(true);

    const circuitWarnings = res.warnings.filter((w) =>
      w.includes("Photo mirror circuit breaker tripped for lubbock"),
    );

    expect(circuitWarnings).toHaveLength(1);
    expect(circuitWarnings[0]).toContain("5 consecutive timeouts/transport errors");
  });

  test("rejects corrupt sub-100B JPEG stubs without storing them or tripping the transport circuit breaker", async () => {
    const stubJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);

    const mirror = createInMemoryPhotoMirror({
      appOrigin: "https://junkyardindex.com",
      fetchImpl: async () =>
        new Response(stubJpeg, { status: 200, headers: { "content-type": "image/jpeg" } }),
    });

    const res: ReplayResult = await Effect.runPromise(
      replayRecordedRun({
        definition: makeMirrorSource(),
        recording: makeRecording("2026-12-27", "stub"),
        baseTimeMs: Date.parse("2026-12-27T06:00:00.000Z"),
        photoMirror: mirror,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(mirror.downloadCount()).toBe(1);
    expect(mirror.savedKeys()).toHaveLength(0);
    expect(res.vehicles[0]?.vehicle.imageUrl).toBeNull();
    expect(res.warnings.some((w) => w.includes("too small"))).toBe(true);
  });

  test("reuses permanent legacy /api/inventory-photos/<sha256> URLs with 0 downloads and survives 500/404 photo-host outage", async () => {
    const legacyUrl = `https://junkyardindex.com/api/inventory-photos/${SAMPLE_HASH}`;

    const priorCar: CensusVehicle = {
      source: "vinplus",
      vin: "1FMCU03165DA08377",
      year: 2005,
      make: "Ford",
      model: "ESCAPE",
      color: null,
      stockNumber: "000000000847",
      imageUrl: legacyUrl,
      availableDate: "2026-12-01",
      locationCode: LUBBOCK_YARD.code,
      locationName: LUBBOCK_YARD.name,
      locationCity: LUBBOCK_YARD.city,
      state: LUBBOCK_YARD.stateName,
      stateAbbr: LUBBOCK_YARD.state,
      lat: LUBBOCK_YARD.lat ?? 0,
      lng: LUBBOCK_YARD.lng ?? 0,
      section: null,
      row: "1",
      space: null,
      detailsUrl: LUBBOCK_YARD.websiteUrl,
      partsUrl: null,
      pricesUrl: null,
      engine: null,
      trim: null,
      transmission: null,
    };

    const failingMirror = createInMemoryPhotoMirror({
      appOrigin: "https://junkyardindex.com",
      fetchImpl: async () => new Response("Origin Down", { status: 503 }),
    });

    const res: ReplayResult = await Effect.runPromise(
      replayRecordedRun({
        definition: makeMirrorSource(),
        recording: makeRecording("2026-12-29", "outage"),
        baseTimeMs: Date.parse("2026-12-29T06:00:00.000Z"),
        photoMirror: failingMirror,
        priorState: {
          priorCountsByYard: new Map([[LUBBOCK_YARD.code, 1]]),
          priorVehiclesByYard: new Map([[LUBBOCK_YARD.code, [priorCar]]]),
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(failingMirror.downloadCount()).toBe(0);
    expect(res.vehicles[0]?.vehicle.imageUrl).toBe(legacyUrl);
  });
});
