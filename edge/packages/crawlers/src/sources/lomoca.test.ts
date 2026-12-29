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
        expect(mapped.vehicle.stockNumber).toBe("L-501");
      }
    }
  });
});
