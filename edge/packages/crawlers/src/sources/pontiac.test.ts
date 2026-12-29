import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import type { IngestionDay, JsonValue } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedPageEntry, type RecordedRun } from "../testing/replay.ts";
import { PONTIAC_SOURCE } from "./pontiac.ts";

const DAY: IngestionDay = "2026-12-29";
const ORIGIN = "https://u-pullandsave.com";

const CONTACT_HTML = `<!doctype html><html><body>
  <div itemscope itemtype="https://schema.org/AutoPartsStore">
    <span itemprop="name">U-Pull and Save Pontiac</span>
    <span itemprop="streetAddress">240 E. Columbia</span>
    <span itemprop="addressLocality">Pontiac</span>
    <span itemprop="addressRegion">MI</span>
    <span itemprop="postalCode">48340</span>
    <meta itemprop="telephone" content="+12486185000" />
    <p>Vehicle Purchasing &amp; Part Sales</p>
  </div>
</body></html>`;

function page(
  path: string,
  body: JsonValue,
  opts?: { readonly mime?: string; readonly status?: number },
): RecordedPageEntry {
  const url = `${ORIGIN}${path}`;
  const isHtml = opts?.mime === "text/html";

  return {
    envelope: {
      version: 1,
      source: "pontiac",
      day: DAY,
      runId: "pontiac-test",
      request: { method: "GET", url, requestBody: null },
      response: {
        status: opts?.status ?? 200,
        finalUrl: url,
        headers: { "content-type": isHtml ? "text/html; charset=utf-8" : "application/json" },
      },
    },
    bodyText: isHtml ? String(body) : JSON.stringify(body),
  };
}

function makeBaseRecording(opts?: {
  readonly dropControlFromSearch?: boolean;
  readonly inject403OnDetail?: boolean;
}): RecordedRun {
  const searchRows = [
    ...(opts?.dropControlFromSearch === true
      ? []
      : [
          {
            vehicleID: 1001,
            stockID: "P100001",
            modelYear: 2015,
            modelMake: "FORD",
            modelName: "FOCUS",
            colorOfVehicle: "BLU",
            yardRow: 12,
          },
        ]),
    {
      vehicleID: 1002,
      stockID: "P100002",
      modelYear: 2015,
      modelMake: "FORD",
      modelName: "FOCUS",
      colorOfVehicle: "RED",
      yardRow: 14,
    },
    {
      vehicleID: 1003,
      stockID: "P100003",
      modelYear: 2015,
      modelMake: "FORD",
      modelName: "FOCUS",
      colorOfVehicle: "BLK",
      yardRow: 15,
    },
  ];

  const pages: RecordedPageEntry[] = [
    page("/used-car-parts-pontiac", CONTACT_HTML, { mime: "text/html" }),
    page("/api/vehicles/recent/105", [
      {
        vehicleID: 1001,
        storeNumber: 105,
        modelYear: 2015,
        vehicleMake: "FORD",
        modelName: "FOCUS",
      },
    ]),
    page("/api/vehicles/years", [{ modelYear: 2015 }]),
    page("/api/vehicles/make/2015", [{ vehicleMake: "FORD" }]),
    page("/api/vehicles/model/2015/FORD", [
      { hollanderModel: "FOCUS", trueModel: "FOCUS", mmdCD: "1", mmdCategory: "CAR" },
    ]),
    page("/api/vehicles/search/?store=105&year=2015&make=FORD&model=FOCUS", searchRows),
  ];

  if (opts?.inject403OnDetail === true) {
    pages.push(page("/api/vehicles/1001", { error: "throttled" }, { status: 403 }));
  }

  pages.push(
    page("/api/vehicles/1001", {
      vehicleID: 1001,
      storeNumber: 105,
      stockID: "P100001",
      VIN: "1FADP3F23FL123456",
      modelYear: 2015,
      vehicleMake: "FORD",
      modelName: "FOCUS",
      colorOfVehicle: "BLUE",
      YardLocation: "YARD",
      YardLocationDT: "2026-12-20T15:30:00Z",
      YardRow: 12,
      images: [
        {
          referenceID: 1001,
          displayOrder: 2,
          imageMedium:
            "https://static.u-pullandsave.com/medium/22222222-2222-2222-2222-222222222222.jpg",
        },
        {
          referenceID: 1001,
          displayOrder: 1,
          imageMedium:
            "https://static.u-pullandsave.com/medium/11111111-1111-1111-1111-111111111111.jpg",
        },
      ],
    }),
    // 404 departed vehicle is cleanly skipped
    page("/api/vehicles/1002", { error: "not found" }, { status: 404 }),
    // Non-YARD location is excluded cleanly
    page("/api/vehicles/1003", {
      vehicleID: 1003,
      storeNumber: 105,
      stockID: "P100003",
      VIN: "1FADP3F25FL654321",
      modelYear: 2015,
      vehicleMake: "FORD",
      modelName: "FOCUS",
      colorOfVehicle: "BLACK",
      YardLocation: "PROCESSING",
      YardLocationDT: "2026-12-21T10:00:00Z",
      YardRow: 15,
      images: [],
    }),
  );

  return { source: "pontiac", day: DAY, runId: "pontiac-test", pages };
}

describe("Pontiac U-Pull and Save unified-engine source", () => {
  test("traverses contact -> controls -> years -> makes -> models -> search -> details, defers HTTP 403, and picks lowest displayOrder photo", async () => {
    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: PONTIAC_SOURCE,
        recording: makeBaseRecording({ inject403OnDetail: true }),
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.deferCount).toBe(1);
    expect(res.vehicles).toHaveLength(1);
    expect(res.vehicles[0]?.vehicle).toEqual({
      source: "pontiac",
      vin: "1FADP3F23FL123456",
      year: 2015,
      make: "Ford",
      model: "FOCUS",
      color: "Blue",
      stockNumber: "P100001",
      imageUrl: "https://static.u-pullandsave.com/medium/11111111-1111-1111-1111-111111111111.jpg",
      availableDate: "2026-12-20T15:30:00.000Z",
      locationCode: "105",
      locationName: "U-Pull and Save Pontiac",
      locationCity: "Pontiac",
      state: "Michigan",
      stateAbbr: "MI",
      lat: 42.6684624,
      lng: -83.2932624,
      section: null,
      row: "12",
      space: null,
      detailsUrl: "https://u-pullandsave.com/vehicles/1001",
      partsUrl: null,
      pricesUrl: null,
      engine: null,
      trim: null,
      transmission: null,
    });
  });

  test("fails closed when recent-arrival control is missed by search enumeration", async () => {
    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: PONTIAC_SOURCE,
        recording: makeBaseRecording({ dropControlFromSearch: true }),
        maxTransientAdvances: 0,
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(res.finalOutcome)) {
      const outcome = res.finalOutcome.outcomes[0];
      expect(outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)).toBe(true);
    }
  });

  test("retries transient HTTP 500 in place, backs off repeated HTTP 403s across 15m..60m, and sends JunkyardIndex/1.0 UA", async () => {
    const base = makeBaseRecording();
    const detailIdx = base.pages.findIndex((p) => p.envelope.request.url.endsWith("/1001"));
    const observedUas: string[] = [];
    const chunkClocks: number[] = [];

    const pages = [
      ...base.pages.slice(0, detailIdx),
      // Single HTTP 500 recovers in place without deferring
      page("/api/vehicles/1001", { error: "boom" }, { status: 500 }),
      // 3 consecutive HTTP 403s back off 15m -> 30m -> 60m before succeeding
      page("/api/vehicles/1001", { error: "blocked" }, { status: 403 }),
      page("/api/vehicles/1001", { error: "blocked" }, { status: 403 }),
      page("/api/vehicles/1001", { error: "blocked" }, { status: 403 }),
      ...base.pages.slice(detailIdx),
    ];

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: PONTIAC_SOURCE,
        recording: { ...base, pages },
        maxTransientAdvances: 4,
        onBeforeChunk: (_idx, clockMs) => {
          chunkClocks.push(clockMs);

          return clockMs;
        },
        wrapFetch: (baseFetch) => async (input, init) => {
          const ua = new Headers(init?.headers).get("user-agent");

          if (ua !== null) observedUas.push(ua);

          return baseFetch(input, init);
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.deferCount).toBe(3);
    expect(res.vehicles).toHaveLength(1);
    expect(observedUas.every((ua) => ua === "JunkyardIndex/1.0")).toBe(true);
    const elapsedMs = (chunkClocks.at(-1) ?? 0) - (chunkClocks[0] ?? 0);
    expect(elapsedMs).toBeGreaterThanOrEqual((15 + 30 + 60) * 60_000);
  });

  test("quarantines conflicting real VINs across distinct Pontiac donor IDs", async () => {
    const makeValidVin = (index: number): string => {
      const weights = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2] as const;
      const letters = "ABCDEFGHJKLMNPRSTUVWXYZ";
      const values = "12345678123457923456789";
      const prefix8 = "1FADP3F2";
      const suffix8 = `FL${String(100000 + index).slice(-6)}`;
      const draft = `${prefix8}0${suffix8}`;
      let sum = 0;

      for (let i = 0; i < 17; i += 1) {
        const ch = draft[i] ?? "0";
        const val = /^\d$/u.test(ch) ? Number(ch) : Number(values[letters.indexOf(ch)]);
        sum += val * (weights[i] ?? 0);
      }

      const rem = sum % 11;
      const check = rem === 10 ? "X" : String(rem);

      return `${prefix8}${check}${suffix8}`;
    };

    const sharedVin = makeValidVin(0);

    // 16 donors: donors 1001 and 1002 share the same real VIN with distinct detailsUrl/stockID
    const donorIds = Array.from({ length: 16 }, (_, i) => 1001 + i);

    const searchRows = donorIds.map((id, i) => ({
      vehicleID: id,
      stockID: `P${100001 + i}`,
      modelYear: 2015,
      modelMake: "FORD",
      modelName: "FOCUS",
      colorOfVehicle: "BLU",
      yardRow: 10 + i,
    }));

    const detailPages = donorIds.map((id, i) =>
      page(`/api/vehicles/${id}`, {
        vehicleID: id,
        storeNumber: 105,
        stockID: `P${100001 + i}`,
        VIN: i <= 1 ? sharedVin : makeValidVin(i),
        modelYear: 2015,
        vehicleMake: "FORD",
        modelName: "FOCUS",
        colorOfVehicle: "BLUE",
        YardLocation: "YARD",
        YardLocationDT: "2026-12-20T15:30:00Z",
        YardRow: 10 + i,
        images: [],
      }),
    );

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: PONTIAC_SOURCE,
        recording: {
          source: "pontiac",
          day: DAY,
          runId: "pontiac-conflict",
          pages: [
            page("/used-car-parts-pontiac", CONTACT_HTML, { mime: "text/html" }),
            page("/api/vehicles/recent/105", [
              {
                vehicleID: 1001,
                storeNumber: 105,
                modelYear: 2015,
                vehicleMake: "FORD",
                modelName: "FOCUS",
              },
            ]),
            page("/api/vehicles/years", [{ modelYear: 2015 }]),
            page("/api/vehicles/make/2015", [{ vehicleMake: "FORD" }]),
            page("/api/vehicles/model/2015/FORD", [
              { hollanderModel: "FOCUS", trueModel: "FOCUS", mmdCD: "1", mmdCategory: "CAR" },
            ]),
            page("/api/vehicles/search/?store=105&year=2015&make=FORD&model=FOCUS", searchRows),
            ...detailPages,
          ],
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.vehicles).toHaveLength(14);
    expect(res.vehicles.some((v) => v.vehicle.vin === sharedVin)).toBe(false);
  });
});
