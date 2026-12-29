import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import type { IngestionDay } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedPageEntry, type RecordedRun } from "../testing/replay.ts";
import { createWpFilterListingSource } from "./wp-filter-listing.ts";

const DAY: IngestionDay = "2026-12-29";

const DEMO_SOURCE = createWpFilterListingSource({
  source: "weller",
  label: "Demo Filter Listing",
  origin: "https://demo.example.com",
  pageSize: 2,
  allowedListingHosts: ["demo.example.com"],
  allowedImageHosts: ["ik.imagekit.io"],
  requireSpecCells: true,
  preferDataSrcImage: true,
  normalizeColor: true,
  includeSourceMake: true,
  rejectDashPlaceholders: true,
  maxYearMode: "2100",
  yard: {
    code: "demo-yard",
    name: "Demo Yard",
    operator: "Demo Yard",
    address: "100 Main St",
    city: "Demo",
    state: "MI",
    postalCode: "49519",
    phone: "555-555-5555",
    email: null,
    lat: 42.9,
    lng: -85.7,
    websiteUrl: "https://demo.example.com/",
    initialMinimumCount: 1,
  },
});

function listingCard(
  id: number,
  vin: string,
  year: string,
  make: string,
  model: string,
  color = "DARK BLUE",
): string {
  return [
    `<div class="inventory clearfix" data-listing="${id}">`,
    `<a class="inventory" href="https://demo.example.com/listings/car-${id}/">`,
    `<img class="preview" data-src="https://ik.imagekit.io/demo/${id}.jpg" src="/placeholder.png" />`,
    `<table>`,
    `<tr class="listing_category_date-added"><td class="option primary">Date Added:</td><td class="spec">12/28/2026</td></tr>`,
    `<tr class="listing_category_year"><td class="option primary">Year:</td><td class="spec">${year}</td></tr>`,
    `<tr class="listing_category_make"><td class="option primary">Make:</td><td class="spec">${make}</td></tr>`,
    `<tr class="listing_category_model"><td class="option primary">Model:</td><td class="spec">${model}</td></tr>`,
    `<tr class="listing_category_vin-number"><td class="option secondary">VIN:</td><td class="spec">${vin}</td></tr>`,
    `<tr class="listing_category_exterior-color"><td class="option secondary">Color:</td><td class="spec">${color}</td></tr>`,
    `<tr class="listing_category_engine"><td class="option secondary">Engine:</td><td class="spec">2.4L I4</td></tr>`,
    `<tr class="listing_category_transmission"><td class="option secondary">Transmission:</td><td class="spec">Automatic</td></tr>`,
    `</table></a></div>`,
  ].join("");
}

function ajaxPage(
  page: number,
  bodyObj: { readonly content: string; readonly number: number },
): RecordedPageEntry {
  return {
    envelope: {
      version: 1,
      source: "weller",
      day: DAY,
      runId: "wp-filter-test",
      request: {
        method: "POST",
        url: "https://demo.example.com/wp-admin/admin-ajax.php",
        requestBody: `action=filter_listing&paged=${page}`,
      },
      response: {
        status: 200,
        finalUrl: "https://demo.example.com/wp-admin/admin-ajax.php",
        headers: { "content-type": "text/html; charset=UTF-8" },
      },
    },
    bodyText: JSON.stringify(bodyObj),
  };
}

describe("wp-filter-listing platform", () => {
  test("paginates admin-ajax filter_listing, parses primary/secondary spec cells, and enforces check-digit VIN", async () => {
    const recording: RecordedRun = {
      source: "weller",
      day: DAY,
      runId: "wp-filter-test",
      pages: [
        ajaxPage(1, {
          number: 4,
          content:
            listingCard(101, "1HGCM82633A004352", "2014", "HONDA", "ACCORD") +
            listingCard(102, "1HGCM82603A100002", "2015", "HONDA", "CIVIC"), // invalid check digit
        }),
        ajaxPage(2, {
          number: 4,
          content:
            listingCard(103, "1FA6P8CFXH5100003", "2017", "FORD", "MUSTANG", "---") +
            listingCard(104, "4T1BF1FK0EU100004", "2016", "TOYOTA", "CAMRY"),
        }),
      ],
    };

    const res = await Effect.runPromise(replayRecordedRun({ definition: DEMO_SOURCE, recording }));

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.requestsServed).toBe(2);
    expect(res.vehicles.length).toBe(3);
    expect(res.rejectedDetails.length).toBe(1);
    expect(res.vehicles[0]?.vehicle.vin).toBe("1HGCM82633A004352");
    expect(res.vehicles[0]?.vehicle.availableDate).toBe("2026-12-28");
    expect(res.vehicles[0]?.vehicle.imageUrl).toBe("https://ik.imagekit.io/demo/101.jpg");
    expect(res.vehicles[0]?.vehicle.engine).toBe("2.4L I4");
    expect(res.vehicles[1]?.vehicle.color).toBeNull();
  });

  test("fails closed when total changes mid-crawl or page card count is truncated", async () => {
    const driftRecording: RecordedRun = {
      source: "weller",
      day: DAY,
      runId: "wp-filter-drift",
      pages: [
        ajaxPage(1, {
          number: 3,
          content:
            listingCard(101, "1HGCM82633A100001", "2014", "HONDA", "ACCORD") +
            listingCard(102, "1FA6P8CF5H5100003", "2017", "FORD", "MUSTANG"),
        }),
        ajaxPage(2, {
          number: 4,
          content:
            listingCard(103, "1HGCM82633A100001", "2014", "HONDA", "ACCORD") +
            listingCard(104, "1FA6P8CF5H5100003", "2017", "FORD", "MUSTANG"),
        }),
      ],
    };

    const res = await Effect.runPromise(
      replayRecordedRun({ definition: DEMO_SOURCE, recording: driftRecording }),
    );

    expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(res.finalOutcome)) {
      expect(res.finalOutcome.outcomes.some(VerifiedYardOutcomes.$is("KeptYard"))).toBe(true);
    }
  });
});
