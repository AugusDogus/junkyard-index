import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import type { IngestionDay } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedPageEntry, type RecordedRun } from "../testing/replay.ts";
import { RIGHTWAY_SOURCE } from "./rightway.ts";

const DAY: IngestionDay = "2026-12-29";
const ORIGIN = "https://rightwayautorecycling.com";
const SCRIPT_URL = `${ORIGIN}/wp-content/plugins/wp-inventory-manager/js/wpinventory.js?ver=2.5.12`;

function entry(
  url: string,
  contentType: string,
  bodyText: string,
  extra?: Record<string, string>,
): RecordedPageEntry {
  return {
    envelope: {
      version: 1,
      source: "rightway",
      day: DAY,
      runId: "rightway-test",
      request: { method: "GET", url, requestBody: null },
      response: {
        status: 200,
        finalUrl: url,
        headers: { "content-type": contentType, ...extra },
      },
    },
    bodyText,
  };
}

const RIGHTWAY_LOW_FLOOR =
  RIGHTWAY_SOURCE.yards.kind === "static"
    ? {
        ...RIGHTWAY_SOURCE,
        yards: {
          kind: "static" as const,
          yards: RIGHTWAY_SOURCE.yards.yards.map((y) => ({ ...y, initialMinimumCount: 1 })),
        },
      }
    : RIGHTWAY_SOURCE;

describe("rightway unified-engine source", () => {
  test("verifies home owner, cached static script, 181 floor, and parses wpinventory_loop table", async () => {
    if (RIGHTWAY_SOURCE.yards.kind === "static") {
      expect(RIGHTWAY_SOURCE.yards.yards[0]?.initialMinimumCount).toBe(181);
    }

    const homeHtml = [
      "<!doctype html><html><body>",
      "<p>Rightway Auto Recycling is a you-pull-it yard. Vehicle List Inventory changes daily. We are located at 7945 TN 100 W. Decaturville, TN 38329 731-549-3179.</p>",
      `<a href="${ORIGIN}/vehicle-search/">Inventory</a>`,
      `<a href="${ORIGIN}/price-list/">Prices</a>`,
      "</body></html>",
    ].join("");

    const catalogHtml = [
      "<!doctype html><html><body>",
      "<p>check which parts are still available on each vehicle 7945 TN-100 Decaturville, TN 38329 731-549-3179</p>",
      `<script id="wpinventory-common-js" src="${SCRIPT_URL}"></script>`,
      '<table class="wpinventory_loop wpinventory_loop_all wpinventory_loop_all_table">',
      '<thead><tr><th class="inventory_date_added">Date Added</th><th class="inventory_year">Year</th><th class="inventory_make">Make</th><th class="inventory_model">Model</th><th class="inventory_number">Stock #</th><th class="inventory_fob">Color</th><th class="inventory_serial">VIN</th></tr></thead>',
      "<tbody>",
      '<tr class="wpinventory_item wpinventoryitem-101">',
      `<td class="inventory_date_added"><a href="${ORIGIN}/vehicle-search/?inventory_id=101">12/28/2026</a>`,
      `<td class="inventory_year"><a href="${ORIGIN}/vehicle-search/?inventory_id=101">2015</a>`,
      `<td class="inventory_make"><a href="${ORIGIN}/vehicle-search/?inventory_id=101">HONDA</a>`,
      `<td class="inventory_model"><a href="${ORIGIN}/vehicle-search/?inventory_id=101">ACCORD</a>`,
      `<td class="inventory_number"><a href="${ORIGIN}/vehicle-search/?inventory_id=101">12-34-56</a>`,
      `<td class="inventory_fob"><a href="${ORIGIN}/vehicle-search/?inventory_id=101">BLUE</a>`,
      `<td class="inventory_serial"><a href="${ORIGIN}/vehicle-search/?inventory_id=101">1HGCM82633A100001</a>`,
      "</tr></tbody></table></body></html>",
    ].join("");

    const scriptJs = "jQuery(function($){ $( 'table.wpinventory_loop' ).DataTable(); });";

    const recording: RecordedRun = {
      source: "rightway",
      day: DAY,
      runId: "rightway-test",
      pages: [
        entry(`${ORIGIN}/`, "text/html; charset=UTF-8", homeHtml),
        entry(SCRIPT_URL, "application/javascript", scriptJs, {
          "cf-cache-status": "HIT",
          age: "259202",
        }),
        entry(`${ORIGIN}/vehicle-search/`, "text/html; charset=UTF-8", catalogHtml),
      ],
    };

    const res = await Effect.runPromise(
      replayRecordedRun({ definition: RIGHTWAY_LOW_FLOOR, recording }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.requestsServed).toBe(3);
    expect(res.vehicles.length).toBe(1);
    expect(res.vehicles[0]?.vehicle.pricesUrl).toBe(`${ORIGIN}/price-list/`);
    expect(res.vehicles[0]?.vehicle.stockNumber).toBe("12-34-56");
    expect(res.vehicles[0]?.vehicle.color).toBe("Blue");
    expect(res.vehicles[0]?.vehicle.availableDate).toBe("2026-12-28T00:00:00.000Z");

    if (ChunkRunOutcome.$is("Complete")(res.finalOutcome)) {
      expect(res.finalOutcome.outcomes.some(VerifiedYardOutcomes.$is("AcceptedYard"))).toBe(true);
    }
  });
});
