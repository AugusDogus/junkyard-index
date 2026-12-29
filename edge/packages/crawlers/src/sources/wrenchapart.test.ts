import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import type { IngestionDay, JsonValue } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedPageEntry, type RecordedRun } from "../testing/replay.ts";
import { WRENCHAPART_SOURCE } from "./wrenchapart.ts";

const DAY: IngestionDay = "2026-12-29";

function jsonPage(url: string, payload: JsonValue, status = 200): RecordedPageEntry {
  return {
    envelope: {
      version: 1,
      source: "wrenchapart",
      day: DAY,
      runId: "wa-test",
      request: { method: "GET", url, requestBody: null },
      response: {
        status,
        finalUrl: url,
        headers: { "content-type": "application/json" },
      },
    },
    bodyText: JSON.stringify(payload),
  };
}

const SAMPLE_LOCATIONS = [
  {
    id: 2,
    name: "Austin",
    slug: "austin",
    street: "1301 FM 1327",
    city: "Austin",
    state: "TX",
    zip: "78747",
    phone: "512-501-6946",
    geoLat: 30.1234,
    geoLng: -97.7654,
  },
  {
    id: 3,
    name: "Belton",
    slug: "belton",
    street: "4000 S I-35",
    city: "Belton",
    state: "Texas",
    zip: "76513",
    phone: "254-831-4905",
    geoLat: 31.0234,
    geoLng: -97.4654,
  },
];

describe("Wrench-A-Part unified-engine source", () => {
  test("discovers yards once, maps fields accurately, and preserves pre-1981 serials while rejecting post-1981 short VINs", async () => {
    const recording: RecordedRun = {
      source: "wrenchapart",
      day: DAY,
      runId: "wa-test",
      pages: [
        jsonPage("https://api.wrenchapart.com/locations", SAMPLE_LOCATIONS),
        jsonPage("https://api.wrenchapart.com/v1/vehicles?locationId=2", [
          {
            yard: 2,
            vin: "1HGCM82633A004352",
            modelYear: 2003,
            make: { name: "HONDA" },
            model: { name: "ACCORD" },
            photo: "https://cdn.wrenchapart.com/car1.jpg",
            color: "SIL",
            stockNumber: "A100",
            dateAdded: "2026-12-20T12:00:00Z",
            row: { id: 14 },
          },
          {
            yard: 2,
            vin: "3W62H144845",
            modelYear: 1973,
            make: { name: "FORD" },
            model: { name: "LTD" },
            photo: null,
            color: null,
            stockNumber: "A101",
            dateAdded: null,
            row: null,
          },
          {
            yard: 2,
            vin: "1FA6P8CF5H5100001",
            modelYear: 2017,
            make: { name: "FORD" },
            model: { name: "MUSTANG" },
            photo: null,
            color: "RED",
            stockNumber: "A103",
            dateAdded: null,
            row: { id: 15 },
          },
          {
            yard: 2,
            vin: "5J8TB4H59DL02378",
            modelYear: 2013,
            make: { name: "ACURA" },
            model: { name: "RDX" },
            photo: null,
            color: null,
            stockNumber: "A102",
            dateAdded: null,
            row: null,
          },
        ]),
        jsonPage("https://api.wrenchapart.com/v1/vehicles?locationId=3", [
          {
            yard: 3,
            vin: "1FTFW1ET5DFC12345",
            modelYear: 2013,
            make: { name: "FORD" },
            model: { name: "F-150" },
            photo: null,
            color: "WHITE",
            stockNumber: "B200",
            dateAdded: "2026-12-22T00:00:00.000Z",
            row: { id: 8 },
          },
        ]),
      ],
    };

    const res = await Effect.runPromise(
      replayRecordedRun({ definition: WRENCHAPART_SOURCE, recording }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.requestsServed).toBe(3);
    expect(res.vehicles).toHaveLength(5);
    expect(res.rejectedDetails).toHaveLength(0);

    const shortVinCar = res.vehicles.find((v) => v.vehicle.stockNumber === "A102")?.vehicle;
    expect(shortVinCar?.vin).toMatch(/^~nv1:wrenchapart:2:/u);
    expect(shortVinCar?.detailsUrl).toBe("https://wrenchapart.com/vehicle-info/5J8TB4H59DL02378");

    const accord = res.vehicles.find((v) => v.vehicle.vin === "1HGCM82633A004352")?.vehicle;
    expect(accord).toEqual({
      source: "wrenchapart",
      vin: "1HGCM82633A004352",
      year: 2003,
      make: "Honda",
      model: "ACCORD",
      color: "Silver",
      stockNumber: "A100",
      imageUrl: "https://cdn.wrenchapart.com/car1.jpg",
      availableDate: "2026-12-20T12:00:00.000Z",
      locationCode: "2",
      locationName: "Wrench-A-Part - Austin",
      locationCity: "Austin",
      state: "Texas",
      stateAbbr: "TX",
      lat: 30.1234,
      lng: -97.7654,
      section: null,
      row: "14",
      space: null,
      detailsUrl: "https://wrenchapart.com/vehicle-info/1HGCM82633A004352",
      partsUrl: null,
      pricesUrl: "https://wrenchapart.com/austin-price-list.html",
      engine: null,
      trim: null,
      transmission: null,
    });
  });

  test("holds a yard when locationId filter leaks another yard's vehicle or returns HTTP 206", async () => {
    const recording: RecordedRun = {
      source: "wrenchapart",
      day: DAY,
      runId: "wa-mismatch",
      pages: [
        jsonPage("https://api.wrenchapart.com/locations", SAMPLE_LOCATIONS.slice(0, 1)),
        jsonPage("https://api.wrenchapart.com/v1/vehicles?locationId=2", [
          {
            yard: 99,
            vin: "1HGCM82633A004352",
            modelYear: 2003,
            make: { name: "HONDA" },
            model: { name: "ACCORD" },
          },
        ]),
      ],
    };

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: WRENCHAPART_SOURCE,
        recording,
        maxTransientAdvances: 0,
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(res.finalOutcome)) {
      const outcome = res.finalOutcome.outcomes[0];
      expect(outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)).toBe(true);
    }

    const partialRes = await Effect.runPromise(
      replayRecordedRun({
        definition: WRENCHAPART_SOURCE,
        recording: {
          source: "wrenchapart",
          day: DAY,
          runId: "wa-206",
          pages: [
            jsonPage("https://api.wrenchapart.com/locations", SAMPLE_LOCATIONS.slice(0, 1)),
            jsonPage("https://api.wrenchapart.com/v1/vehicles?locationId=2", [], 206),
          ],
        },
        maxTransientAdvances: 0,
      }),
    );

    expect(ChunkRunOutcome.$is("RetryLater")(partialRes.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("RetryLater")(partialRes.finalOutcome)) {
      const outcome = partialRes.finalOutcome.outcomes[0];
      expect(outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)).toBe(true);

      if (outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)) {
        expect(outcome.reason).toBe("transport-blocked");
      }
    }
  });

  test("retries a transient HTTP 500 in place and recovers the yard cleanly", async () => {
    const recording: RecordedRun = {
      source: "wrenchapart",
      day: DAY,
      runId: "wa-500-recover",
      pages: [
        jsonPage("https://api.wrenchapart.com/locations", SAMPLE_LOCATIONS.slice(0, 1)),
        jsonPage("https://api.wrenchapart.com/v1/vehicles?locationId=2", { error: "oops" }, 500),
        jsonPage("https://api.wrenchapart.com/v1/vehicles?locationId=2", [
          {
            yard: 2,
            vin: "1HGCM82633A004352",
            modelYear: 2003,
            make: { name: "HONDA" },
            model: { name: "ACCORD" },
            stockNumber: "A100",
          },
        ]),
      ],
    };

    const res = await Effect.runPromise(
      replayRecordedRun({ definition: WRENCHAPART_SOURCE, recording }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.requestsServed).toBe(3);
    expect(res.vehicles).toHaveLength(1);
  });
});
