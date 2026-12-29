import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import type { IngestionDay, JsonValue } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedPageEntry, type RecordedRun } from "../testing/replay.ts";
import { GOPULLIT_SOURCE } from "./gopullit.ts";

const DAY: IngestionDay = "2026-12-29";
const ORIGIN = "https://gopullit.com";

function jsonPage(pageNum: number, payload: JsonValue): RecordedPageEntry {
  const url = `${ORIGIN}/wp-json/apppresser/v1/inventory?page=${pageNum}`;

  return {
    envelope: {
      version: 1,
      source: "gopullit",
      day: DAY,
      runId: "gopullit-test",
      request: { method: "GET", url, requestBody: null },
      response: {
        status: 200,
        finalUrl: url,
        headers: { "content-type": "application/json; charset=UTF-8" },
      },
    },
    bodyText: JSON.stringify(payload),
  };
}

describe("gopullit unified-engine source", () => {
  test("stops on short page, skips placeholder photos, and rejects truncated non-canonical VINs", async () => {
    const records = [
      {
        id: 1,
        title: "JX-100",
        created_at: "2026-12-28",
        make: "Honda",
        model: "Accord",
        vin: "1HGCM82633A100001",
        yardCity: "Jacksonville",
        yardState: "FL",
        yardDate: "12/28/26",
        year: "2014",
        location: "Row 5",
        gallery: [
          { full: `${ORIGIN}/wp-content/uploads/no-image.jpg`, thumbnail: null },
          { full: `${ORIGIN}/wp-content/uploads/real.jpg`, thumbnail: null },
        ],
      },
      {
        id: 2,
        title: "AE-200",
        created_at: "2026-12-28",
        make: "Ford",
        model: "Focus",
        vin: "1FA6P8CF5H5100003",
        yardCity: "Norcross",
        yardState: "GA",
        yardDate: "12/27/26",
        year: "2017",
        location: "Row 8",
      },
      {
        id: 3,
        title: "GN-300",
        created_at: "2026-12-28",
        make: "Toyota",
        model: "Camry",
        vin: "4T1BF1FK5EU100004",
        yardCity: "Gainesville",
        yardState: "GA",
        yardDate: "12/26/26",
        year: "2014",
        location: null,
      },
      {
        id: 4,
        title: "TL-400",
        created_at: "2026-12-28",
        make: "Nissan",
        model: "Altima",
        vin: "1N4AL3AP8DC100005",
        yardCity: "Tallahassee",
        yardState: "FL",
        yardDate: "12/25/26",
        year: "2013",
        location: "Row 1",
      },
      {
        id: 11,
        title: "JX-101",
        created_at: "2026-12-28",
        make: "Honda",
        model: "CR-V",
        vin: "1G1ZB5ST8LF900001",
        yardCity: "Jacksonville",
        yardState: "FL",
        yardDate: "12/28/26",
        year: "2015",
        location: "Row 6",
      },
      {
        id: 12,
        title: "JX-102",
        created_at: "2026-12-28",
        make: "Honda",
        model: "Fit",
        vin: "1G1ZB5STXLF900002",
        yardCity: "Jacksonville",
        yardState: "FL",
        yardDate: "12/28/26",
        year: "2016",
        location: "Row 7",
      },
      {
        id: 13,
        title: "JX-103",
        created_at: "2026-12-28",
        make: "Honda",
        model: "Pilot",
        vin: "1FA6P8CFXH5100003",
        yardCity: "Jacksonville",
        yardState: "FL",
        yardDate: "12/28/26",
        year: "2017",
        location: "Row 9",
      },
      {
        id: 5,
        title: "JX-BAD",
        created_at: "2026-12-28",
        make: "Honda",
        model: "Civic",
        vin: "1HGCP2F36CA71595", // 16-char truncated VIN
        yardCity: "Jacksonville",
        yardState: "FL",
        yardDate: "12/28/26",
        year: "2012",
        location: "Row 2",
      },
    ];

    const recording: RecordedRun = {
      source: "gopullit",
      day: DAY,
      runId: "gopullit-test",
      pages: [jsonPage(1, records)],
    };

    const res = await Effect.runPromise(
      replayRecordedRun({ definition: GOPULLIT_SOURCE, recording }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.requestsServed).toBe(1);
    expect(res.vehicles.length).toBe(7);
    expect(res.rejectedDetails.length).toBe(1);

    const jax = res.vehicles.find((v) => v.vehicle.locationCode === "GPI-JAX")?.vehicle;

    expect(jax?.imageUrl).toBe(`${ORIGIN}/wp-content/uploads/real.jpg`);
    expect(jax?.availableDate).toBe("2026-12-28T00:00:00.000Z");
    expect(jax?.detailsUrl).toBe(`${ORIGIN}/inventory/jx-100/`);
  });

  test("fails closed on empty page 1", async () => {
    const recording: RecordedRun = {
      source: "gopullit",
      day: DAY,
      runId: "gopullit-empty",
      pages: [jsonPage(1, [])],
    };

    const res = await Effect.runPromise(
      replayRecordedRun({ definition: GOPULLIT_SOURCE, recording }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(false);
    expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);
  });

  test("fails closed when incomplete metadata skips exceed 10%", async () => {
    const records = [
      { id: 1, title: "A", created_at: "2026-12-28", make: null, model: null, vin: null },
      {
        id: 2,
        title: "JX-100",
        created_at: "2026-12-28",
        make: "Honda",
        model: "Accord",
        vin: "1HGCM82633A100001",
        yardCity: "Jacksonville",
        yardState: "FL",
        yardDate: "12/28/26",
        year: "2014",
      },
    ];

    const recording: RecordedRun = {
      source: "gopullit",
      day: DAY,
      runId: "gopullit-skip-guard",
      pages: [jsonPage(1, records)],
    };

    const res = await Effect.runPromise(
      replayRecordedRun({ definition: GOPULLIT_SOURCE, recording }),
    );

    expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(res.finalOutcome)) {
      expect(
        res.finalOutcome.outcomes.every((o) => !VerifiedYardOutcomes.$is("AcceptedYard")(o)),
      ).toBe(true);
    }
  });
});
