import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import type { IngestionDay } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedPageEntry, type RecordedRun } from "../testing/replay.ts";
import { RIGHTWAY_SOURCE } from "./rightway.ts";

const DAY: IngestionDay = "2026-12-31";
const ORIGIN = "https://rightwayautorecycling.com";
const SCRIPT_BASE = `${ORIGIN}/wp-content/plugins/wp-inventory-manager/js/wpinventory.js`;
const SCRIPT_URL = `${SCRIPT_BASE}?ver=2.5.13`;

const HOME_HTML = [
  "<!doctype html><html><body>",
  "<p>Rightway Auto Recycling is a you-pull-it yard. Vehicle List Inventory changes daily. We are located at 7945 TN 100 W. Decaturville, TN 38329 731-549-3179.</p>",
  `<a href="${ORIGIN}/vehicle-search/">Inventory</a>`,
  `<a href="${ORIGIN}/price-list/">Prices</a>`,
  "</body></html>",
].join("");

const CLIENT_SIDE_SCRIPT_JS = "jQuery(function($){ $( 'table.wpinventory_loop' ).DataTable(); });";

function buildCatalogHtml(scriptTag: string, extraScript = ""): string {
  return [
    "<!doctype html><html><body>",
    "<p>check which parts are still available on each vehicle 7945 TN-100 Decaturville, TN 38329 731-549-3179</p>",
    scriptTag,
    extraScript,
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
}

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
  test("verifies home owner, discovers versioned plugin script, enforces 181 floor, and parses wpinventory_loop table", async () => {
    if (RIGHTWAY_SOURCE.yards.kind === "static") {
      expect(RIGHTWAY_SOURCE.yards.yards[0]?.initialMinimumCount).toBe(181);
    }

    const catalogHtml = buildCatalogHtml(
      `<script id="wpinventory-common-js" src="${SCRIPT_URL}"></script>`,
    );

    const recording: RecordedRun = {
      source: "rightway",
      day: DAY,
      runId: "rightway-test",
      pages: [
        entry(`${ORIGIN}/`, "text/html; charset=UTF-8", HOME_HTML),
        entry(`${ORIGIN}/vehicle-search/`, "text/html; charset=UTF-8", catalogHtml),
        entry(SCRIPT_URL, "application/javascript", CLIENT_SIDE_SCRIPT_JS, {
          "cf-cache-status": "HIT",
          age: "259202",
        }),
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

  test("handles wp-inventory-manager version bumps and unversioned wpinventory.js by fetching the published script URL", async () => {
    for (const scriptUrl of [`${SCRIPT_BASE}?ver=2.5.14`, SCRIPT_BASE]) {
      const catalogHtml = buildCatalogHtml(
        `<script id="wpinventory-common-js" src="${scriptUrl}"></script>`,
      );

      const recording: RecordedRun = {
        source: "rightway",
        day: DAY,
        runId: "rightway-version-bump",
        pages: [
          entry(`${ORIGIN}/`, "text/html; charset=UTF-8", HOME_HTML),
          entry(`${ORIGIN}/vehicle-search/`, "text/html; charset=UTF-8", catalogHtml),
          entry(scriptUrl, "application/javascript", CLIENT_SIDE_SCRIPT_JS),
        ],
      };

      const res = await Effect.runPromise(
        replayRecordedRun({ definition: RIGHTWAY_LOW_FLOOR, recording }),
      );

      expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
      expect(res.requestsServed).toBe(3);
      expect(res.vehicles.length).toBe(1);
    }
  });

  test("fails closed with zero accepted yards when the discovered pagination script switches away from client-side DataTable()", async () => {
    const catalogHtml = buildCatalogHtml(
      `<script id="wpinventory-common-js" src="${SCRIPT_URL}"></script>`,
    );

    const serverSideScript =
      "jQuery(function($){ $( 'table.wpinventory_loop' ).DataTable({ serverSide: true, ajax: '/wp-admin/admin-ajax.php' }); });";

    const recording: RecordedRun = {
      source: "rightway",
      day: DAY,
      runId: "rightway-script-changed",
      pages: [
        entry(`${ORIGIN}/`, "text/html; charset=UTF-8", HOME_HTML),
        entry(`${ORIGIN}/vehicle-search/`, "text/html; charset=UTF-8", catalogHtml),
        entry(SCRIPT_URL, "application/javascript", serverSideScript),
      ],
    };

    const res = await Effect.runPromise(
      replayRecordedRun({ definition: RIGHTWAY_LOW_FLOOR, recording }),
    );

    expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);
    expect(res.requestsServed).toBe(3);
    expect(res.vehicles.length).toBe(0);

    if (ChunkRunOutcome.$is("Failed")(res.finalOutcome)) {
      expect(res.finalOutcome.reason).toContain("Zero accepted yards");
      expect(res.finalOutcome.outcomes.every(VerifiedYardOutcomes.$is("KeptYard"))).toBe(true);
    }
  });

  test.each([
    [
      "foreign script origin",
      `<script id="wpinventory-common-js" src="https://other.example/wp-content/plugins/wp-inventory-manager/js/wpinventory.js?ver=2.5.13"></script>`,
      "",
    ],
    [
      "unexpected script pathname",
      `<script id="wpinventory-common-js" src="${ORIGIN}/wp-content/plugins/wp-inventory-manager/js/other.js?ver=2.5.13"></script>`,
      "",
    ],
    [
      "extra script query parameter",
      `<script id="wpinventory-common-js" src="${SCRIPT_URL}&amp;mode=ajax"></script>`,
      "",
    ],
    [
      "inline script configuring DataTable",
      `<script id="wpinventory-common-js" src="${SCRIPT_URL}"></script>`,
      '<script>jQuery("table.wpinventory_loop").DataTable({serverSide:true});</script>',
    ],
  ])("rejects %s before accepting any yard", async (_label, scriptTag, extraScript) => {
    const recording: RecordedRun = {
      source: "rightway",
      day: DAY,
      runId: "rightway-bad-contract",
      pages: [
        entry(`${ORIGIN}/`, "text/html; charset=UTF-8", HOME_HTML),
        entry(
          `${ORIGIN}/vehicle-search/`,
          "text/html; charset=UTF-8",
          buildCatalogHtml(scriptTag, extraScript),
        ),
      ],
    };

    const res = await Effect.runPromise(
      replayRecordedRun({ definition: RIGHTWAY_LOW_FLOOR, recording }),
    );

    expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);
    expect(res.requestsServed).toBe(2);
    expect(res.vehicles.length).toBe(0);
  });
});
