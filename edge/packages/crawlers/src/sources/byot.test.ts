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

const BYOT_YARD_SPECS = [
  { code: "1123", prefix: "STK", min: 428 },
  { code: "1183", prefix: "BCS", min: 322 },
  { code: "1218", prefix: "BMT", min: 357 },
  { code: "1259", prefix: "BTR", min: 345 },
  { code: "1289", prefix: "JMS", min: 323 },
] as const;

function makeValidVin(index: number): string {
  const weights = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2] as const;
  const letters = "ABCDEFGHJKLMNPRSTUVWXYZ";
  const values = "12345678123457923456789";
  const prefix8 = "1HGCM826";
  const suffix8 = `3A${String(100000 + index).slice(-6)}`;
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
}

function makeByotRecord(prefix: string, seq: number, photographed: boolean) {
  return {
    VehicleRno: seq + 1,
    StockId: `${prefix}${10000 + seq}`,
    VIN: makeValidVin(seq),
    Year: 2010,
    Make: "HONDA",
    Model: "ACCORD",
    Color: "Silver",
    Reference: "2.4L",
    YardDtTm: "2026-12-20T08:00:00Z",
    YardRow: 10,
    images: photographed
      ? [
          `https://storage.googleapis.com/byotautoparts.appspot.com/yard_inventory/${prefix}${seq}.jpg`,
        ]
      : [],
  };
}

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

    const cappedBody = JSON.stringify(cappedArrivals);

    const recording: RecordedRun = {
      source: "byot",
      day: DAY,
      runId: "byot-cap",
      pages: BYOT_YARD_SPECS.map(() => ({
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
        bodyText: cappedBody,
      })),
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
      expect(res.finalOutcome.outcomes).toHaveLength(BYOT_YARD_SPECS.length);

      for (const spec of BYOT_YARD_SPECS) {
        const held = res.finalOutcome.outcomes.find(
          (o) => VerifiedYardOutcomes.$is("KeptYard")(o) && o.code === spec.code,
        );

        expect(held).toBeDefined();
      }
    }
  });

  test("runs 5 independent per-yard chains: HTTP 500 on one yard holds only that yard with zero loss in the other 4 yards, and transient 500 recovers in place", async () => {
    const emptySearchJson = JSON.stringify({
      search_id: 1,
      data: { availableVehicles: [], compatibleVehicles: [] },
    });

    let transient500Fired = false;

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: BYOT_SOURCE,
        recording: { source: "byot", day: DAY, runId: "byot-isolate", pages: [] },
        maxChunks: 200,
        maxTransientAdvances: 10,
        wrapFetch: () => async (input, init) => {
          const url = input instanceof URL ? input.href : input;
          const loc = new Headers(init?.headers).get("location") ?? "";
          const spec = BYOT_YARD_SPECS.find((y) => y.code === loc);

          if (spec === undefined) {
            return new Response("unknown yard", { status: 400 });
          }

          const yardIdx = BYOT_YARD_SPECS.indexOf(spec);

          if (url.includes("recent-arrivals")) {
            // Persistent HTTP 500 on Waco (1123) arrivals must hold only Waco
            if (spec.code === "1123") {
              return new Response("origin down", {
                status: 500,
                headers: { "content-type": "text/plain" },
              });
            }

            // Single transient HTTP 500 on Bryan (1183) arrivals must recover in place
            if (spec.code === "1183" && !transient500Fired) {
              transient500Fired = true;

              return new Response("transient error", {
                status: 500,
                headers: { "content-type": "text/plain" },
              });
            }

            const rows = Array.from({ length: spec.min }, (_, i) =>
              makeByotRecord(spec.prefix, yardIdx * 10_000 + i, true),
            );

            return new Response(JSON.stringify(rows), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }

          // Put 1 unphotographed vehicle on the final query (YUGO/GV) for each healthy yard
          // to prove every healthy yard completes its entire 1,338-query chain.
          if (url.includes("make=YUGO&model=GV")) {
            const unphoto = makeByotRecord(spec.prefix, yardIdx * 10_000 + 9_000, false);

            return new Response(
              JSON.stringify({
                search_id: 2,
                data: { availableVehicles: [unphoto], compatibleVehicles: [] },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }

          return new Response(emptySearchJson, {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      }),
    );

    expect(transient500Fired).toBe(true);
    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(res.finalOutcome)) {
      const wacoOutcome = res.finalOutcome.outcomes.find(
        (o) => VerifiedYardOutcomes.$is("KeptYard")(o) && o.code === "1123",
      );

      expect(wacoOutcome).toBeDefined();

      for (const healthy of BYOT_YARD_SPECS.slice(1)) {
        const acc = res.finalOutcome.outcomes.find(
          (o) => VerifiedYardOutcomes.$is("AcceptedYard")(o) && o.yard.code === healthy.code,
        );

        expect(acc).toBeDefined();

        if (acc !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(acc)) {
          expect(acc.observedCount).toBe(healthy.min + 1);
        }
      }
    }
  });

  test("holds Waco cleanly when its arrivals feed is truncated to 450 rows and omits photographed cars found in search", async () => {
    const emptySearchJson = JSON.stringify({
      search_id: 1,
      data: { availableVehicles: [], compatibleVehicles: [] },
    });

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: BYOT_SOURCE,
        recording: { source: "byot", day: DAY, runId: "byot-waco-trunc", pages: [] },
        maxChunks: 200,
        maxTransientAdvances: 0,
        wrapFetch: () => async (input, init) => {
          const url = input instanceof URL ? input.href : input;
          const loc = new Headers(init?.headers).get("location") ?? "";
          const spec = BYOT_YARD_SPECS.find((y) => y.code === loc);

          if (spec === undefined) {
            return new Response("unknown yard", { status: 400 });
          }

          const yardIdx = BYOT_YARD_SPECS.indexOf(spec);

          if (url.includes("recent-arrivals")) {
            // Waco arrivals truncated to 450 rows (above 428 floor, but missing photographed cars!)
            const count = spec.code === "1123" ? 450 : spec.min;

            const rows = Array.from({ length: count }, (_, i) =>
              makeByotRecord(spec.prefix, yardIdx * 10_000 + i, true),
            );

            return new Response(JSON.stringify(rows), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }

          // Search returns 30 photographed Waco cars outside the truncated 450-row arrivals feed
          if (spec.code === "1123" && url.includes("make=ACURA&model=CL")) {
            const omittedPhotographed = Array.from({ length: 30 }, (_, i) =>
              makeByotRecord("STK", 500 + i, true),
            );

            return new Response(
              JSON.stringify({
                search_id: 2,
                data: { availableVehicles: omittedPhotographed, compatibleVehicles: [] },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }

          return new Response(emptySearchJson, {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(res.finalOutcome)) {
      const wacoHeld = res.finalOutcome.outcomes.find(
        (o) => VerifiedYardOutcomes.$is("KeptYard")(o) && o.code === "1123",
      );

      expect(wacoHeld).toBeDefined();

      for (const healthy of BYOT_YARD_SPECS.slice(1)) {
        const acc = res.finalOutcome.outcomes.find(
          (o) => VerifiedYardOutcomes.$is("AcceptedYard")(o) && o.yard.code === healthy.code,
        );

        expect(acc).toBeDefined();
      }
    }
  });
});
