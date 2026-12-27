import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "./brand.ts";
import {
  createInMemoryPhotoMirror,
  createRemoteR2PhotoMirror,
  type EnginePhotoMirror,
} from "./photo-mirror.ts";
import {
  PageBody,
  VehicleResult,
  YardService,
  type CensusVehicle,
  type IngestionDay,
  type SourceDefinition,
  type YardDefinition,
} from "./public.ts";
import { ChunkRunOutcome } from "./runner.ts";
import { replayRecordedRun, type RecordedRun, type ReplayResult } from "../testing/replay.ts";

const SAMPLE_JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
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
              stableKey:
                "https://api.yardsmartapp.com/rails/active_storage/blobs/redirect/car-1.jpg",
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
          stableKey: "https://api.yardsmartapp.com/rails/active_storage/blobs/redirect/lub.jpg",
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
});
