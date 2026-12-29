import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import type { IngestionDay } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedPageEntry, type RecordedRun } from "../testing/replay.ts";
import { GOPULLIT_SOURCE } from "./gopullit.ts";

const DAY: IngestionDay = "2026-12-29";
const ORIGIN = "https://gopullit.com";

function jsonPage(pageNum: number, payload: readonly MockGopullitRecord[]): RecordedPageEntry {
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

const GOPULLIT_LOW_FLOOR =
  GOPULLIT_SOURCE.yards.kind === "static"
    ? {
        ...GOPULLIT_SOURCE,
        yards: {
          kind: "static" as const,
          yards: GOPULLIT_SOURCE.yards.yards.map((y) => ({ ...y, initialMinimumCount: 1 })),
        },
      }
    : GOPULLIT_SOURCE;

interface MockGopullitRecord {
  readonly id: number;
  readonly title: string;
  readonly created_at: string;
  readonly make: string | null;
  readonly model: string | null;
  readonly vin: string | null;
  readonly yardCity?: string | null;
  readonly yardState?: string | null;
  readonly yardDate?: string | null;
  readonly year?: string | null;
  readonly location?: string | null;
  readonly gallery?: readonly { readonly full: string | null; readonly thumbnail: string | null }[];
}

function makeRecord(id: number, overrides: Partial<MockGopullitRecord> = {}): MockGopullitRecord {
  return {
    id,
    title: `JX-${id}`,
    created_at: "2026-12-28",
    make: "Honda",
    model: "Accord",
    vin: `1HGCM82633A${String(100000 + id).slice(-6)}`,
    yardCity: "Jacksonville",
    yardState: "FL",
    yardDate: "12/28/26",
    year: "2014",
    location: "Row 5",
    ...overrides,
  };
}

function makeFullPage(startId: number): readonly MockGopullitRecord[] {
  return Array.from({ length: 10 }, (_, idx) => makeRecord(startId + idx));
}

describe("gopullit unified-engine source", () => {
  test("configures production per-yard minimums summing to 500 and vin-or-yard-id identity mode", () => {
    expect(GOPULLIT_SOURCE.identityMode).toBe("vin-or-yard-id");
    expect(GOPULLIT_SOURCE.yards.kind).toBe("static");

    if (GOPULLIT_SOURCE.yards.kind !== "static") return;

    const floors = Object.fromEntries(
      GOPULLIT_SOURCE.yards.yards.map((y) => [y.code, y.initialMinimumCount]),
    );

    expect(floors).toEqual({
      "GPI-JAX": 228,
      "GPI-ATL-EAST": 98,
      "GPI-GAINESVILLE": 82,
      "GPI-TALLAHASSEE": 92,
    });
  });

  test("confirms EOF on page+1 === [] after short terminal page and preserves 16-char VINs via ~nv1 yard IDs", async () => {
    const records = [
      makeRecord(1, {
        title: "JX-100",
        vin: "1HGCM82633A100001",
        gallery: [
          { full: `${ORIGIN}/wp-content/uploads/no-image.jpg`, thumbnail: null },
          { full: `${ORIGIN}/wp-content/uploads/real.jpg`, thumbnail: null },
        ],
      }),
      makeRecord(2, {
        title: "AE-200",
        make: "Ford",
        model: "Focus",
        vin: "1FA6P8CF5H5100003",
        yardCity: "Norcross",
        yardState: "GA",
        yardDate: "12/27/26",
        year: "2017",
        location: "Row 8",
      }),
      makeRecord(3, {
        title: "GN-300",
        make: "Toyota",
        model: "Camry",
        vin: "4T1BF1FK5EU100004",
        yardCity: "Gainesville",
        yardState: "GA",
        yardDate: "12/26/26",
        year: "2014",
        location: null,
      }),
      makeRecord(4, {
        title: "TL-400",
        make: "Nissan",
        model: "Altima",
        vin: "1N4AL3AP8DC100005",
        yardCity: "Tallahassee",
        yardState: "FL",
        yardDate: "12/25/26",
        year: "2013",
        location: "Row 1",
      }),
      makeRecord(5, {
        title: "GPI0336498",
        make: "Honda",
        model: "Civic",
        vin: "1HGCP2F36CA71595", // 16-char truncated VIN preserved via ~nv1 yard ID
        year: "2012",
        location: "Row 2",
      }),
    ];

    const recording: RecordedRun = {
      source: "gopullit",
      day: DAY,
      runId: "gopullit-test",
      pages: [jsonPage(1, records), jsonPage(2, []), jsonPage(3, []), jsonPage(4, [])],
    };

    const res = await Effect.runPromise(
      replayRecordedRun({ definition: GOPULLIT_LOW_FLOOR, recording }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.requestsServed).toBe(4);
    expect(res.vehicles.length).toBe(5);
    expect(res.rejectedDetails.length).toBe(0);

    const jax = res.vehicles.find((v) => v.vehicle.stockNumber === "JX-100")?.vehicle;

    expect(jax?.imageUrl).toBe(`${ORIGIN}/wp-content/uploads/real.jpg`);
    expect(jax?.availableDate).toBe("2026-12-28T00:00:00.000Z");
    expect(jax?.detailsUrl).toBe(`${ORIGIN}/inventory/jx-100/`);

    const truncated = res.vehicles.find((v) => v.vehicle.stockNumber === "GPI0336498")?.vehicle;

    expect(truncated?.vin).toBe("~nv1:gopullit:GPI-JAX:GPI0336498:g1");
    expect(truncated?.detailsUrl).toBe(`${ORIGIN}/inventory/gpi0336498/`);
  });

  test("holds the yard when short page 300 + empty page 301 are followed by non-empty page 302", async () => {
    const pages: RecordedPageEntry[] = [];

    for (let p = 1; p < 300; p += 1) {
      pages.push(jsonPage(p, makeFullPage((p - 1) * 10 + 1)));
    }

    // Mid-stream short page 300 (6 rows), empty page 301, then non-empty page 302.
    pages.push(jsonPage(300, makeFullPage(3001).slice(0, 6)));
    pages.push(jsonPage(301, []));
    pages.push(jsonPage(302, makeFullPage(3021)));

    const recording: RecordedRun = {
      source: "gopullit",
      day: DAY,
      runId: "gopullit-midstream-short-then-empty",
      pages,
    };

    const res = await Effect.runPromise(
      replayRecordedRun({ definition: GOPULLIT_LOW_FLOOR, recording, maxChunks: 20 }),
    );

    expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(res.finalOutcome)) {
      expect(
        res.finalOutcome.outcomes.every((o) => !VerifiedYardOutcomes.$is("AcceptedYard")(o)),
      ).toBe(true);
    }
  });

  test("holds the yard when two consecutive empty pages (450 + 451) are followed by non-empty page 452", async () => {
    const pages: RecordedPageEntry[] = [];

    for (let p = 1; p < 450; p += 1) {
      pages.push(jsonPage(p, makeFullPage((p - 1) * 10 + 1)));
    }

    // Two consecutive transient empty pages 450 + 451 followed by full page 452.
    pages.push(jsonPage(450, []));
    pages.push(jsonPage(451, []));
    pages.push(jsonPage(452, makeFullPage(4521)));

    const recording: RecordedRun = {
      source: "gopullit",
      day: DAY,
      runId: "gopullit-midstream-double-empty",
      pages,
    };

    const res = await Effect.runPromise(
      replayRecordedRun({ definition: GOPULLIT_LOW_FLOOR, recording, maxChunks: 20 }),
    );

    expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(res.finalOutcome)) {
      expect(
        res.finalOutcome.outcomes.every((o) => !VerifiedYardOutcomes.$is("AcceptedYard")(o)),
      ).toBe(true);
    }
  });

  test("holds the yard when early EOF drops >15% below priorRun total", async () => {
    const pages: RecordedPageEntry[] = [];

    for (let p = 1; p <= 20; p += 1) {
      pages.push(jsonPage(p, makeFullPage((p - 1) * 10 + 1)));
    }

    // 3 consecutive empty pages at 21..23 (200 records vs 500 prior live -> 60% drop).
    pages.push(jsonPage(21, []), jsonPage(22, []), jsonPage(23, []));

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: GOPULLIT_LOW_FLOOR,
        priorState: {
          priorCountsByYard: new Map([["GPI-JAX", 500]]),
        },
        recording: {
          source: "gopullit",
          day: DAY,
          runId: "gopullit-prior-drop-guard",
          pages,
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(res.finalOutcome)) {
      const held = res.finalOutcome.outcomes.find(VerifiedYardOutcomes.$is("KeptYard"));
      const detail = held?.detail ?? res.finalOutcome.reason;

      expect(detail).toContain(">15% drop");
      expect(
        res.finalOutcome.outcomes.every((o) => !VerifiedYardOutcomes.$is("AcceptedYard")(o)),
      ).toBe(true);
    }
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
      makeRecord(2, { title: "JX-100", vin: "1HGCM82633A100001" }),
    ];

    const recording: RecordedRun = {
      source: "gopullit",
      day: DAY,
      runId: "gopullit-skip-guard",
      pages: [jsonPage(1, records), jsonPage(2, []), jsonPage(3, []), jsonPage(4, [])],
    };

    const res = await Effect.runPromise(
      replayRecordedRun({ definition: GOPULLIT_LOW_FLOOR, recording }),
    );

    expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(res.finalOutcome)) {
      expect(
        res.finalOutcome.outcomes.every((o) => !VerifiedYardOutcomes.$is("AcceptedYard")(o)),
      ).toBe(true);
    }
  });
});
