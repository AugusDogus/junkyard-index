import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import type { IngestionDay } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedPageEntry, type RecordedRun } from "../testing/replay.ts";
import { INDIANRIVER_SOURCE } from "./indianriver.ts";

const DAY: IngestionDay = "2026-12-29";
const ORIGIN = "https://indianriverautosalvage.com";

function htmlPage(
  url: string,
  bodyText: string,
  extraHeaders?: Readonly<Record<string, string>>,
): RecordedPageEntry {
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
        headers: { "content-type": "text/html; charset=UTF-8", ...extraHeaders },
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
      { state: { expectedTotal: null, seenIds: [], bufferedRows: [] } },
    );

    const dupRow = outcome.cars?.find((c) => c.row.vin === "1HGCM82633A100001")?.row;
    const singleRow = outcome.cars?.find((c) => c.row.vin === "1FA6P8CF5H5100003")?.row;

    expect(dupRow?.availableDate).toBeNull();
    expect(singleRow?.availableDate).toBe("2026-12-28");
    expect(INDIANRIVER_SOURCE.site.userAgentProfile).toBe("bot");

    if (ChunkRunOutcome.$is("Failed")(res.finalOutcome)) {
      const held = res.finalOutcome.outcomes.find(VerifiedYardOutcomes.$is("KeptYard"));

      expect(held?.reason).toBe("below-minimum-floor");
      expect(held?.observedCount).toBe(2);
    }
  });

  test("fails closed on cross-page repeated item IDs and resolves cross-page duplicate VIN date and YMM conflicts", async () => {
    const ownerHtml = [
      "<!doctype html><html><body>",
      "<p>Visit the auto salvage yard of Indian River U-Pull-It 4600 45th St, Vero Beach, Florida 32967 (772) 569-1563</p>",
      `<a href="${ORIGIN}/inventory-3/">Inventory</a>`,
      "</body></html>",
    ].join("");

    const pageHref = (pageIdx: number) =>
      `${ORIGIN}/inventory-3?inventory_page=${pageIdx}&status=0&status_all=0&status_label=Status&sort_label=Sort+By&categories=1&button=Search&search_label=Search+For&inventory_search=&sortby=inventory_number&sortdir=&inventory_sort_by=inventory_number&inventory_category_id=&inventory_status=`;

    const pageUrl = (pageIdx: number) =>
      pageIdx === 0
        ? `${ORIGIN}/inventory-3/`
        : `${ORIGIN}/inventory-3/?inventory_page=${pageIdx}&status=0&status_all=0&status_label=Status&sort_label=Sort+By&categories=1&button=Search&search_label=Search+For&inventory_search=&sortby=inventory_number&sortdir=&inventory_sort_by=inventory_number&inventory_category_id=&inventory_status=`;

    const makeRow = (
      id: number,
      year: string,
      make: string,
      model: string,
      vin: string,
      arrival: string,
    ) =>
      `<tr class="wpinventory_item wpinventoryitem-${id}"><td class="inventory_year">${year}<td class="inventory_make">${make}<td class="inventory_model">${model}<td class="inventory_description">REF<td class="inventory_number">${vin}<td class="inventory_date_added">${arrival}<td class="inventory_name">Title</tr>`;

    const makeCatalog = (pageIdx: number, total: number, rowsHtml: readonly string[]) => {
      const start = pageIdx * 500 + 1;
      const end = pageIdx * 500 + rowsHtml.length;

      return [
        "<!doctype html><html><body>",
        '<table class="wpinventory_loop_all_table">',
        "<thead><tr><th>Year:</th><th>Make:</th><th>Model:</th><th>Reference:</th><th>Row:</th><th>Arrival Date:</th><th>Name:</th></tr></thead>",
        `<tbody>${rowsHtml.join("")}</tbody></table>`,
        '<div class="wpinventory_pagination">',
        `<span class="wpinventory_showing">Showing ${start} - ${end} of ${total} items</span>`,
        pageIdx === 0
          ? `<a class="page page_current" href="${pageHref(0)}">1</a><a class="page" href="${pageHref(1)}">2</a><a class="page page_next" href="${pageHref(1)}">&gt;</a>`
          : `<a class="page page_prev" href="${pageHref(0)}">&lt;</a><a class="page" href="${pageHref(0)}">1</a><a class="page page_current" href="${pageHref(1)}">2</a>`,
        "</div></body></html>",
      ].join("");
    };

    const page0Rows = Array.from({ length: 500 }, (_, i) => {
      if (i === 498) {
        // Cross-page date conflict VIN.
        return makeRow(499, "2014", "HONDA", "ACCORD", "1HGCM82633A100001", "11/19/2025");
      }

      if (i === 499) {
        // Cross-page YMM conflict VIN.
        return makeRow(500, "2015", "FORD", "FOCUS", "1FA6P8CF5H5100003", "12/01/2026");
      }

      return makeRow(
        i + 1,
        "2016",
        "TOYOTA",
        "CAMRY",
        `4T1BF1FK5EU${String(200000 + i).slice(-6)}`,
        "12/28/2026",
      );
    });

    // 1. Cross-page repeated item ID (item 499 overlaps into page 1) fails closed.
    const overlapRows = [
      makeRow(499, "2014", "HONDA", "ACCORD", "1HGCM82633A100001", "11/19/2025"),
      makeRow(501, "2017", "NISSAN", "ALTIMA", "1N4AL3AP8DC100005", "12/28/2026"),
    ];

    const overlapRes = await Effect.runPromise(
      replayRecordedRun({
        definition: INDIANRIVER_SOURCE,
        recording: {
          source: "indianriver",
          day: DAY,
          runId: "indianriver-overlap",
          pages: [
            htmlPage(`${ORIGIN}/`, ownerHtml),
            htmlPage(pageUrl(0), makeCatalog(0, 502, page0Rows)),
            htmlPage(pageUrl(1), makeCatalog(1, 502, overlapRows)),
          ],
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(overlapRes.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(overlapRes.finalOutcome)) {
      const held = overlapRes.finalOutcome.outcomes.find(VerifiedYardOutcomes.$is("KeptYard"));

      expect(held?.detail).toContain("repeated item ID 499");
    }

    // 2. Cross-page duplicate VINs: date conflict -> null availableDate; YMM conflict -> both rejected.
    const crossPageRows = [
      makeRow(501, "2014", "HONDA", "ACCORD", "1HGCM82633A100001", "07/02/2026"),
      makeRow(502, "2016", "FORD", "FUSION", "1FA6P8CF5H5100003", "12/01/2026"),
    ];

    const crossRes = await Effect.runPromise(
      replayRecordedRun({
        definition: INDIANRIVER_SOURCE,
        recording: {
          source: "indianriver",
          day: DAY,
          runId: "indianriver-crosspage-vin",
          pages: [
            htmlPage(`${ORIGIN}/`, ownerHtml),
            htmlPage(pageUrl(0), makeCatalog(0, 502, page0Rows)),
            htmlPage(pageUrl(1), makeCatalog(1, 502, crossPageRows)),
          ],
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(crossRes.finalOutcome)).toBe(true);

    const dateConflictCar = crossRes.vehicles.find(
      (v) => v.vehicle.vin === "1HGCM82633A100001",
    )?.vehicle;

    expect(dateConflictCar).toBeDefined();
    expect(dateConflictCar?.availableDate).toBeNull();

    // Conflicting year/model VIN must NOT be published; both rows must be rejected.
    expect(crossRes.vehicles.find((v) => v.vehicle.vin === "1FA6P8CF5H5100003")).toBeUndefined();
    expect(crossRes.rejectedDetails.filter((r) => r.vin === "1FA6P8CF5H5100003").length).toBe(2);
  });

  test("accepts fresh Cloudflare HIT buffered non-final pages (age 7..11s) while still rejecting stale/over-aged cached pages", async () => {
    const ownerHtml = [
      "<!doctype html><html><body>",
      "<p>Visit the auto salvage yard of Indian River U-Pull-It 4600 45th St, Vero Beach, Florida 32967 (772) 569-1563</p>",
      `<a href="${ORIGIN}/inventory-3/">Inventory</a>`,
      "</body></html>",
    ].join("");

    const pageHref = (pageIdx: number) =>
      `${ORIGIN}/inventory-3?inventory_page=${pageIdx}&status=0&status_all=0&status_label=Status&sort_label=Sort+By&categories=1&button=Search&search_label=Search+For&inventory_search=&sortby=inventory_number&sortdir=&inventory_sort_by=inventory_number&inventory_category_id=&inventory_status=`;

    const pageUrl = (pageIdx: number) =>
      pageIdx === 0
        ? `${ORIGIN}/inventory-3/`
        : `${ORIGIN}/inventory-3/?inventory_page=${pageIdx}&status=0&status_all=0&status_label=Status&sort_label=Sort+By&categories=1&button=Search&search_label=Search+For&inventory_search=&sortby=inventory_number&sortdir=&inventory_sort_by=inventory_number&inventory_category_id=&inventory_status=`;

    const makeRow = (seq: number) =>
      `<tr class="wpinventory_item wpinventoryitem-${seq + 1}"><td class="inventory_year">2016<td class="inventory_make">TOYOTA<td class="inventory_model">CAMRY<td class="inventory_description">REF<td class="inventory_number">4T1BF1FK5EU${String(300000 + seq).slice(-6)}<td class="inventory_date_added">12/28/2026<td class="inventory_name">Title</tr>`;

    const total = 1021;

    const makeCatalog = (pageIdx: number, rowsHtml: readonly string[]) => {
      const start = pageIdx * 500 + 1;
      const end = pageIdx * 500 + rowsHtml.length;

      const links = [
        pageIdx > 0 ? `<a class="page page_prev" href="${pageHref(pageIdx - 1)}">&lt;</a>` : "",
        `<a class="page${pageIdx === 0 ? " page_current" : ""}" href="${pageHref(0)}">1</a>`,
        `<a class="page${pageIdx === 1 ? " page_current" : ""}" href="${pageHref(1)}">2</a>`,
        `<a class="page${pageIdx === 2 ? " page_current" : ""}" href="${pageHref(2)}">3</a>`,
        pageIdx < 2 ? `<a class="page page_next" href="${pageHref(pageIdx + 1)}">&gt;</a>` : "",
      ].join("");

      return [
        "<!doctype html><html><body>",
        '<table class="wpinventory_loop_all_table">',
        "<thead><tr><th>Year:</th><th>Make:</th><th>Model:</th><th>Reference:</th><th>Row:</th><th>Arrival Date:</th><th>Name:</th></tr></thead>",
        `<tbody>${rowsHtml.join("")}</tbody></table>`,
        '<div class="wpinventory_pagination">',
        `<span class="wpinventory_showing">Showing ${start} - ${end} of ${total} items</span>`,
        links,
        "</div></body></html>",
      ].join("");
    };

    const page0Html = makeCatalog(
      0,
      Array.from({ length: 500 }, (_, i) => makeRow(i)),
    );

    const page1Html = makeCatalog(
      1,
      Array.from({ length: 500 }, (_, i) => makeRow(500 + i)),
    );

    const page2Html = makeCatalog(
      2,
      Array.from({ length: 21 }, (_, i) => makeRow(1000 + i)),
    );

    // 1. Fresh Cloudflare HIT pages (age 7..11s): all 1,021 vehicles publish with 0 retries.
    const freshRes = await Effect.runPromise(
      replayRecordedRun({
        definition: INDIANRIVER_SOURCE,
        recording: {
          source: "indianriver",
          day: DAY,
          runId: "indianriver-fresh-hit",
          pages: [
            htmlPage(`${ORIGIN}/`, ownerHtml, { "cf-cache-status": "HIT", age: "7" }),
            htmlPage(pageUrl(0), page0Html, { "cf-cache-status": "HIT", age: "8" }),
            htmlPage(pageUrl(1), page1Html, { "cf-cache-status": "HIT", age: "9" }),
            htmlPage(pageUrl(2), page2Html, { "cf-cache-status": "HIT", age: "11" }),
          ],
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(freshRes.finalOutcome)).toBe(true);
    expect(freshRes.requestsServed).toBe(4);
    expect(freshRes.vehicles.length).toBe(1021);

    // 2. Over-aged cached buffered page (age=50000 > 43200): retries uncached and holds yard if still stale.
    const staleRes = await Effect.runPromise(
      replayRecordedRun({
        definition: INDIANRIVER_SOURCE,
        recording: {
          source: "indianriver",
          day: DAY,
          runId: "indianriver-stale-hit",
          pages: [
            htmlPage(`${ORIGIN}/`, ownerHtml),
            htmlPage(pageUrl(0), page0Html, { "cf-cache-status": "HIT", age: "50000" }),
            htmlPage(pageUrl(0), page0Html, { "cf-cache-status": "HIT", age: "50001" }),
          ],
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(staleRes.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(staleRes.finalOutcome)) {
      const held = staleRes.finalOutcome.outcomes.find(VerifiedYardOutcomes.$is("KeptYard"));

      expect(held?.detail).toContain("Stale or cached-empty page");
    }
  });
});
