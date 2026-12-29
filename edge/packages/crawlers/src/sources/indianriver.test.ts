import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import type { IngestionDay } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedPageEntry, type RecordedRun } from "../testing/replay.ts";
import { INDIANRIVER_SOURCE } from "./indianriver.ts";

const DAY: IngestionDay = "2026-12-29";
const ORIGIN = "https://indianriverautosalvage.com";

function htmlPage(url: string, bodyText: string): RecordedPageEntry {
  return {
    envelope: {
      version: 1,
      source: "indianriver",
      day: DAY,
      runId: "indianriver-test",
      request: { method: "GET", url, requestBody: null },
      response: {
        status: 200,
        finalUrl: url,
        headers: { "content-type": "text/html; charset=UTF-8" },
      },
    },
    bodyText,
  };
}

describe("indianriver unified-engine source", () => {
  test("verifies owner page, resolves duplicate VIN arrival-date conflict to null, and reads once", async () => {
    const ownerHtml = [
      "<!doctype html><html><body>",
      "<p>Visit the auto salvage yard of Indian River U-Pull-It 4600 45th St, Vero Beach, Florida 32967 (772) 569-1563</p>",
      `<a href="${ORIGIN}/inventory-3/">Inventory</a>`,
      "</body></html>",
    ].join("");

    const page0Href = `${ORIGIN}/inventory-3?inventory_page=0&status=0&status_all=0&status_label=Status&sort_label=Sort+By&categories=1&button=Search&search_label=Search+For&inventory_search=&sortby=inventory_number&sortdir=&inventory_sort_by=inventory_number&inventory_category_id=&inventory_status=`;

    const catalogHtml = [
      "<!doctype html><html><body>",
      '<table class="wpinventory_loop_all_table">',
      "<thead><tr><th>Year:</th><th>Make:</th><th>Model:</th><th>Reference:</th><th>Row:</th><th>Arrival Date:</th><th>Name:</th></tr></thead>",
      "<tbody>",
      '<tr class="wpinventory_item wpinventoryitem-1"><td class="inventory_year">2014<td class="inventory_make">HONDA<td class="inventory_model">ACCORD<td class="inventory_description">REF<td class="inventory_number">1HGCM82633A100001<td class="inventory_date_added">11/19/2025<td class="inventory_name">Title</tr>',
      '<tr class="wpinventory_item wpinventoryitem-2"><td class="inventory_year">2014<td class="inventory_make">HONDA<td class="inventory_model">ACCORD<td class="inventory_description">REF<td class="inventory_number">1HGCM82633A100001<td class="inventory_date_added">07/02/2026<td class="inventory_name">Title</tr>',
      '<tr class="wpinventory_item wpinventoryitem-3"><td class="inventory_year">2017<td class="inventory_make">FORD<td class="inventory_model">FUSION<td class="inventory_description">REF<td class="inventory_number">1FA6P8CF5H5100003<td class="inventory_date_added">12/28/2026<td class="inventory_name">Title</tr>',
      "</tbody></table>",
      '<div class="wpinventory_pagination">',
      '<span class="wpinventory_showing">Showing 1 - 3 of 3 items</span>',
      `<a class="page page_current" href="${page0Href}">1</a>`,
      "</div></body></html>",
    ].join("");

    const recording: RecordedRun = {
      source: "indianriver",
      day: DAY,
      runId: "indianriver-test",
      pages: [htmlPage(`${ORIGIN}/`, ownerHtml), htmlPage(`${ORIGIN}/inventory-3/`, catalogHtml)],
    };

    const res = await Effect.runPromise(
      replayRecordedRun({ definition: INDIANRIVER_SOURCE, recording }),
    );

    expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);
    expect(res.requestsServed).toBe(2);
    expect(res.rejectedDetails.length).toBe(0);

    // Verify duplicate arrival-date conflict resolves to null via read() directly.
    const outcome = await INDIANRIVER_SOURCE.read(
      {
        key: "indianriver:page:0",
        kind: "listing",
        url: `${ORIGIN}/inventory-3/`,
        expectedMime: "text/html",
        yardCode: "vero-beach",
      },
      {
        finalUrl: `${ORIGIN}/inventory-3/`,
        status: 200,
        fetchedAt: Date.now(),
        cache: { cfCacheStatus: null, ageSeconds: null },
        contentType: "text/html",
        bytes: catalogHtml.length,
        body: catalogHtml,
      },
      { state: { expectedTotal: null } },
    );

    const dupRow = outcome.cars?.find((c) => c.row.vin === "1HGCM82633A100001")?.row;
    const singleRow = outcome.cars?.find((c) => c.row.vin === "1FA6P8CF5H5100003")?.row;

    expect(dupRow?.availableDate).toBeNull();
    expect(singleRow?.availableDate).toBe("2026-12-28");

    if (ChunkRunOutcome.$is("Failed")(res.finalOutcome)) {
      const held = res.finalOutcome.outcomes.find(VerifiedYardOutcomes.$is("KeptYard"));

      expect(held?.reason).toBe("below-minimum-floor");
      expect(held?.observedCount).toBe(2);
    }
  });
});
