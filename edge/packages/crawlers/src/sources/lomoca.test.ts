import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import { VehicleResult, type IngestionDay } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedPageEntry, type RecordedRun } from "../testing/replay.ts";
import { LOMOCA_SOURCE } from "./lomoca.ts";

const DAY: IngestionDay = "2026-12-29";
const ORIGIN = "https://www.lomoca.com";

function makeCard(id: number, title: string, vin: string, stock: string): string {
  return [
    `<a href="${ORIGIN}/trucks/${id}/" class="truck-card">`,
    `<picture><source data-srcset="${ORIGIN}/wp-content/uploads/2026/12/truck-10x8.webp 10w" /><source data-srcset="${ORIGIN}/wp-content/uploads/2026/12/truck-640x480.webp 640w" /></picture>`,
    `<span class="heading__heading">${title}</span>`,
    `<li class="specs__item" data-label="VIN"><div><span>VIN</span></div><div>${vin}</div></li>`,
    `<li class="specs__item" data-label="Stock #"><div><span>Stock #</span></div><div>${stock}</div></li>`,
    "</a>",
  ].join("");
}

const LOMOCA_LOW_FLOOR =
  LOMOCA_SOURCE.yards.kind === "static"
    ? {
        ...LOMOCA_SOURCE,
        yards: {
          kind: "static" as const,
          yards: LOMOCA_SOURCE.yards.yards.map((y) => ({ ...y, initialMinimumCount: 1 })),
        },
      }
    : LOMOCA_SOURCE;

function validVin(index: number): string {
  const weights = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2] as const;
  const letters = "ABCDEFGHJKLMNPRSTUVWXYZ";
  const values = "12345678123457923456789";
  const prefix8 = "1G1ZB5ST";
  const suffix8 = `LF90${String(index).padStart(4, "0")}`;
  const draft = `${prefix8}0${suffix8}`;
  let sum = 0;

  for (let i = 0; i < 17; i += 1) {
    const ch = draft[i] ?? "0";
    const val = /^\d$/u.test(ch) ? Number(ch) : Number(values[letters.indexOf(ch)]);
    sum += val * (weights[i] ?? 0);
  }

  const rem = sum % 11;

  return `${prefix8}${rem === 10 ? "X" : String(rem)}${suffix8}`;
}

describe("lomoca unified-engine source", () => {
  test("extracts restNonce, paginates hny/v1 search, skips LQIP thumbs, and excludes core engines", async () => {
    const searchUrl = `${ORIGIN}/wp-json/hny/v1/products/search?object_type=truck&results_per_page=72&offset=1&orderby=date-desc`;

    const items = [
      { id: 501, html: makeCard(501, "2018 Western Star 4700", "1HGCM82633A004352", "L-501") },
      { id: 502, html: makeCard(502, "2019 Core Engine DD15", "Core Engine", "L-502") },
      { id: 503, html: makeCard(503, "2016 Caterpillar 320", "CAT12345678901234", "L-503") },
    ];

    const pages: RecordedPageEntry[] = [
      {
        envelope: {
          version: 1,
          source: "lomoca",
          day: DAY,
          runId: "lomoca-test",
          request: { method: "GET", url: `${ORIGIN}/trucks/`, requestBody: null },
          response: {
            status: 200,
            finalUrl: `${ORIGIN}/trucks/`,
            headers: { "content-type": "text/html; charset=UTF-8" },
          },
        },
        bodyText:
          '<html><body><script>var cfg = {"restNonce":"abcdef1234"};</script></body></html>',
      },
      {
        envelope: {
          version: 1,
          source: "lomoca",
          day: DAY,
          runId: "lomoca-test",
          request: { method: "GET", url: searchUrl, requestBody: null },
          response: {
            status: 200,
            finalUrl: searchUrl,
            headers: { "content-type": "application/json; charset=UTF-8" },
          },
        },
        bodyText: JSON.stringify({ offset: 1, total: 3, perPage: 72, items }),
      },
    ];

    const recording: RecordedRun = { source: "lomoca", day: DAY, runId: "lomoca-test", pages };

    const res = await Effect.runPromise(
      replayRecordedRun({ definition: LOMOCA_SOURCE, recording }),
    );

    expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);
    expect(res.requestsServed).toBe(2);
    expect(res.rejectedDetails.length).toBe(0);

    // Below 164 floor in 1-car fixture -> held as below-minimum-floor.
    if (ChunkRunOutcome.$is("Failed")(res.finalOutcome)) {
      const held = res.finalOutcome.outcomes.find(VerifiedYardOutcomes.$is("KeptYard"));

      expect(held?.reason).toBe("below-minimum-floor");
      expect(held?.observedCount).toBe(1);
    }

    if (LOMOCA_SOURCE.yards.kind === "static" && LOMOCA_SOURCE.yards.yards[0] !== undefined) {
      const mapped = LOMOCA_SOURCE.toVehicle(
        {
          id: "501",
          url: `${ORIGIN}/trucks/501/`,
          imageUrl: `${ORIGIN}/wp-content/uploads/2026/12/truck-640x480.webp`,
          title: "2018 Western Star 4700",
          stockNumber: "L-501",
          vin: "1HGCM82633A004352",
        },
        LOMOCA_SOURCE.yards.yards[0],
      );

      expect(VehicleResult.$is("Accepted")(mapped)).toBe(true);

      if (VehicleResult.$is("Accepted")(mapped)) {
        expect(mapped.vehicle.make).toBe("Western Star");
        expect(mapped.vehicle.model).toBe("4700");
        expect(mapped.vehicle.sourceMake).toBe("Western Star");
        expect(mapped.vehicle.sourceModel).toBe("4700");
        expect(mapped.vehicle.stockNumber).toBe("L-501");
      }
    }

    expect(LOMOCA_SOURCE.site.userAgentProfile).toBe("bot");
    expect(LOMOCA_SOURCE.site.limits?.notReadMaxRatio?.value).toBe(0.1);
  });

  test("rejects conflicting VIN across pages and keeps highest listing ID for relisted trucks", async () => {
    const url1 = `${ORIGIN}/wp-json/hny/v1/products/search?object_type=truck&results_per_page=72&offset=1&orderby=date-desc`;
    const url2 = `${ORIGIN}/wp-json/hny/v1/products/search?object_type=truck&results_per_page=72&offset=2&orderby=date-desc`;

    const conflictVin = "1HGCM82633A004352";
    const relistVin = "1FA6P8CFXH5100003";

    const page1Items = [
      { id: 100, html: makeCard(100, "2014 Honda Accord", conflictVin, "CONFLICT-1") },
      { id: 200, html: makeCard(200, "2018 Western Star 4700", relistVin, "OLD-200") },
      ...Array.from({ length: 70 }, (_, idx) => ({
        id: 1000 + idx,
        html: makeCard(1000 + idx, "2018 Western Star 4700", validVin(idx + 1), `L-${idx}`),
      })),
    ];

    const page2Items = [
      { id: 101, html: makeCard(101, "2015 Ford Focus", conflictVin, "CONFLICT-2") },
      { id: 905, html: makeCard(905, "2018 Western Star 4700", relistVin, "NEW-905") },
    ];

    const pages: RecordedPageEntry[] = [
      {
        envelope: {
          version: 1,
          source: "lomoca",
          day: DAY,
          runId: "lomoca-conflict-relist",
          request: { method: "GET", url: `${ORIGIN}/trucks/`, requestBody: null },
          response: {
            status: 200,
            finalUrl: `${ORIGIN}/trucks/`,
            headers: { "content-type": "text/html; charset=UTF-8" },
          },
        },
        bodyText:
          '<html><body><script>var cfg = {"restNonce":"abcdef1234"};</script></body></html>',
      },
      {
        envelope: {
          version: 1,
          source: "lomoca",
          day: DAY,
          runId: "lomoca-conflict-relist",
          request: { method: "GET", url: url1, requestBody: null },
          response: {
            status: 200,
            finalUrl: url1,
            headers: { "content-type": "application/json; charset=UTF-8" },
          },
        },
        bodyText: JSON.stringify({ offset: 1, total: 74, perPage: 72, items: page1Items }),
      },
      {
        envelope: {
          version: 1,
          source: "lomoca",
          day: DAY,
          runId: "lomoca-conflict-relist",
          request: { method: "GET", url: url2, requestBody: null },
          response: {
            status: 200,
            finalUrl: url2,
            headers: { "content-type": "application/json; charset=UTF-8" },
          },
        },
        bodyText: JSON.stringify({ offset: 2, total: 74, perPage: 72, items: page2Items }),
      },
    ];

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: LOMOCA_LOW_FLOOR,
        recording: { source: "lomoca", day: DAY, runId: "lomoca-conflict-relist", pages },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.vehicles.length).toBe(71);
    expect(res.vehicles.some((v) => v.vehicle.vin === conflictVin)).toBe(false);
    expect(res.rejectedDetails.filter((r) => r.vin === conflictVin).length).toBe(2);

    const relisted = res.vehicles.find((v) => v.vehicle.vin === relistVin)?.vehicle;

    expect(relisted?.stockNumber).toBe("NEW-905");
    expect(relisted?.detailsUrl).toBe(`${ORIGIN}/trucks/905/`);
  });

  test("fails closed when a later page repeats listing IDs from an earlier page", async () => {
    const page1Items = Array.from({ length: 72 }, (_, idx) => ({
      id: 1000 + idx,
      html: makeCard(1000 + idx, "2018 Western Star 4700", "1HGCM82633A004352", `L-${idx}`),
    }));

    // Page 2 repeats listing id 1000 from page 1.
    const page2Items = [
      { id: 1000, html: makeCard(1000, "2018 Western Star 4700", "1HGCM82633A004352", "L-0") },
    ];

    const url1 = `${ORIGIN}/wp-json/hny/v1/products/search?object_type=truck&results_per_page=72&offset=1&orderby=date-desc`;
    const url2 = `${ORIGIN}/wp-json/hny/v1/products/search?object_type=truck&results_per_page=72&offset=2&orderby=date-desc`;

    const pages: RecordedPageEntry[] = [
      {
        envelope: {
          version: 1,
          source: "lomoca",
          day: DAY,
          runId: "lomoca-dup",
          request: { method: "GET", url: `${ORIGIN}/trucks/`, requestBody: null },
          response: {
            status: 200,
            finalUrl: `${ORIGIN}/trucks/`,
            headers: { "content-type": "text/html; charset=UTF-8" },
          },
        },
        bodyText:
          '<html><body><script>var cfg = {"restNonce":"abcdef1234"};</script></body></html>',
      },
      {
        envelope: {
          version: 1,
          source: "lomoca",
          day: DAY,
          runId: "lomoca-dup",
          request: { method: "GET", url: url1, requestBody: null },
          response: {
            status: 200,
            finalUrl: url1,
            headers: { "content-type": "application/json; charset=UTF-8" },
          },
        },
        bodyText: JSON.stringify({ offset: 1, total: 73, perPage: 72, items: page1Items }),
      },
      {
        envelope: {
          version: 1,
          source: "lomoca",
          day: DAY,
          runId: "lomoca-dup",
          request: { method: "GET", url: url2, requestBody: null },
          response: {
            status: 200,
            finalUrl: url2,
            headers: { "content-type": "application/json; charset=UTF-8" },
          },
        },
        bodyText: JSON.stringify({ offset: 2, total: 73, perPage: 72, items: page2Items }),
      },
    ];

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: LOMOCA_SOURCE,
        recording: { source: "lomoca", day: DAY, runId: "lomoca-dup", pages },
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(res.finalOutcome)) {
      const held = res.finalOutcome.outcomes.find(VerifiedYardOutcomes.$is("KeptYard"));

      expect(held?.reason).not.toBe("below-minimum-floor");
      expect(held?.detail).toContain("repeated listing id 1000");
    }
  });
});
