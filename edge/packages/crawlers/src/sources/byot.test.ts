import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import { VehicleResult } from "../engine/public.ts";
import type { IngestionDay } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { BYOT_QUERIES } from "../platforms/byot-directory.ts";
import { replayRecordedRun, type RecordedRun } from "../testing/replay.ts";
import { BYOT_SOURCE } from "./byot.ts";

const DAY: IngestionDay = "2026-12-29";

describe("BYOT Auto Parts unified-engine source", () => {
  test("preserves the exact 1,338 qualified make/model queries and validates record transformation rules", () => {
    expect(BYOT_QUERIES).toHaveLength(1_338);
    expect(BYOT_QUERIES[0]).toEqual({ make: "ACURA", model: "CL" });
    expect(BYOT_QUERIES.at(-1)).toEqual({ make: "YUGO", model: "GV" });

    expect(BYOT_SOURCE.yards.kind).toBe("static");

    if (BYOT_SOURCE.yards.kind !== "static") return;
    const waco = BYOT_SOURCE.yards.yards[0];

    if (waco === undefined) return;

    const valid = BYOT_SOURCE.toVehicle(
      {
        maxYear: 2027,
        raw: {
          VehicleRno: 12345,
          StockId: "STK10001",
          VIN: "1HGCM82633A004352",
          Year: 2003,
          Make: "HONDA",
          Model: "ACCORD",
          Color: "Silver",
          Reference: "2.4L L4",
          YardDtTm: "2026-12-20T08:00:00Z",
          YardRow: 19,
          images: [
            "https://storage.googleapis.com/byotautoparts.appspot.com/yard_inventory/10001.jpg",
          ],
        },
      },
      waco,
    );

    expect(VehicleResult.$is("Accepted")(valid)).toBe(true);

    if (VehicleResult.$is("Accepted")(valid)) {
      expect(valid.vehicle).toMatchObject({
        source: "byot",
        vin: "1HGCM82633A004352",
        make: "Honda",
        model: "ACCORD",
        color: "Silver",
        stockNumber: "STK10001",
        row: "19",
        engine: "2.4L L4",
        imageUrl:
          "https://storage.googleapis.com/byotautoparts.appspot.com/yard_inventory/10001.jpg",
        detailsUrl: "https://www.byotautoparts.com/locations/waco/inventory/",
      });
    }

    // Wrong yard stock prefix must be rejected
    const wrongPrefix = BYOT_SOURCE.toVehicle(
      {
        maxYear: 2027,
        raw: {
          VehicleRno: 12346,
          StockId: "BCS10001",
          VIN: "1HGCM82633A004352",
          Year: 2003,
          Make: "HONDA",
          Model: "ACCORD",
          images: [],
        },
      },
      waco,
    );

    expect(VehicleResult.$is("Rejected")(wrongPrefix)).toBe(true);

    // Invalid VIN check digit must be rejected
    const badCheckDigit = BYOT_SOURCE.toVehicle(
      {
        maxYear: 2027,
        raw: {
          VehicleRno: 12347,
          StockId: "STK10002",
          VIN: "1HGCM82603A004352",
          Year: 2003,
          Make: "HONDA",
          Model: "ACCORD",
          images: [],
        },
      },
      waco,
    );

    expect(VehicleResult.$is("Rejected")(badCheckDigit)).toBe(true);
  });

  test("fails closed when arrivals hit the 5,000-row silent cap", async () => {
    const cappedArrivals = Array.from({ length: 5_000 }, (_, i) => ({
      VehicleRno: i + 1,
      StockId: `STK${i + 1}`,
      VIN: "1HGCM82633A004352",
      Year: 2003,
      Make: "HONDA",
      Model: "ACCORD",
    }));

    const recording: RecordedRun = {
      source: "byot",
      day: DAY,
      runId: "byot-cap",
      pages: [
        {
          envelope: {
            version: 1,
            source: "byot",
            day: DAY,
            runId: "byot-cap",
            request: {
              method: "GET",
              url: "https://api.byotautoparts.com/inventory/yard/vehicles/recent-arrivals?limit=5000",
              requestBody: null,
            },
            response: {
              status: 200,
              finalUrl:
                "https://api.byotautoparts.com/inventory/yard/vehicles/recent-arrivals?limit=5000",
              headers: { "content-type": "application/json" },
            },
          },
          bodyText: JSON.stringify(cappedArrivals),
        },
      ],
    };

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: BYOT_SOURCE,
        recording,
        maxTransientAdvances: 0,
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(res.finalOutcome)) {
      const waco = res.finalOutcome.outcomes.find(
        (o) => VerifiedYardOutcomes.$is("KeptYard")(o) && o.code === "1123",
      );

      expect(waco).toBeDefined();
    }
  });
});
