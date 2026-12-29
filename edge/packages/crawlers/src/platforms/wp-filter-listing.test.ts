import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import type { IngestionDay } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedPageEntry, type RecordedRun } from "../testing/replay.ts";
import { createWpFilterListingSource } from "./wp-filter-listing.ts";

const DAY: IngestionDay = "2026-12-29";

function makeDemoSource(pageSize = 2) {
  return createWpFilterListingSource({
    source: "weller",
    label: "Demo Filter Listing",
    origin: "https://demo.example.com",
    pageSize,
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
}

const DEMO_SOURCE = makeDemoSource(2);

function listingCard(
  id: number,
  vin: string,
  year: string,
  make: string,
  model: string,
  color = "DARK BLUE",
  dateAdded = "12/28/2026",
): string {
  return [
    `<div class="inventory clearfix" data-listing="${id}">`,
    `<a class="inventory" href="https://demo.example.com/listings/car-${id}/">`,
    `<img class="preview" data-src="https://ik.imagekit.io/demo/${id}.jpg" src="/placeholder.png" />`,
    `<table>`,
    `<tr class="listing_category_date-added"><td class="option primary">Date Added:</td><td class="spec">${dateAdded}</td></tr>`,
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
    const source = makeDemoSource(5);

    expect(source.site.limits?.notReadMaxRatio?.value).toBe(0.1);

    const recording: RecordedRun = {
      source: "weller",
      day: DAY,
      runId: "wp-filter-test",
      pages: [
        ajaxPage(1, {
          number: 10,
          content:
            listingCard(101, "1HGCM82633A004352", "2014", "HONDA", "ACCORD") +
            listingCard(102, "1HGCM82603A100002", "2015", "HONDA", "CIVIC") + // invalid check digit
            listingCard(103, "1FA6P8CFXH5100003", "2017", "FORD", "MUSTANG", "---") +
            listingCard(104, "4T1BF1FK0EU100004", "2016", "TOYOTA", "CAMRY") +
            listingCard(105, "1G1ZB5ST8LF900001", "2018", "CHEVY", "MALIBU"),
        }),
        ajaxPage(2, {
          number: 10,
          content:
            listingCard(106, "1G1ZB5STXLF900002", "2018", "CHEVY", "IMPALA") +
            listingCard(107, "1G1ZB5ST1LF900003", "2018", "CHEVY", "CRUZE") +
            listingCard(108, "1G1ZB5ST3LF900004", "2018", "FORD", "FUSION") +
            listingCard(109, "1G1ZB5ST5LF900005", "2018", "FORD", "ESCAPE") +
            listingCard(110, "1G1ZB5ST7LF900006", "2018", "HONDA", "PILOT"),
        }),
      ],
    };

    const res = await Effect.runPromise(replayRecordedRun({ definition: source, recording }));

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.requestsServed).toBe(2);
    expect(res.vehicles.length).toBe(9);
    expect(res.rejectedDetails.length).toBe(1);

    const accord = res.vehicles.find((v) => v.vehicle.vin === "1HGCM82633A004352")?.vehicle;
    const mustang = res.vehicles.find((v) => v.vehicle.vin === "1FA6P8CFXH5100003")?.vehicle;

    expect(accord?.availableDate).toBe("2026-12-28");
    expect(accord?.imageUrl).toBe("https://ik.imagekit.io/demo/101.jpg");
    expect(accord?.engine).toBe("2.4L I4");
    expect(accord?.sourceMake).toBe("HONDA");
    expect(accord?.sourceModel).toBe("ACCORD");
    expect(mustang?.color).toBeNull();
  });

  test("rejects conflicting VIN claims across pages instead of publishing the first row", async () => {
    const source = makeDemoSource(10);

    const validVin = (index: number): string => {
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
    };

    const fillerVins1 = Array.from({ length: 9 }, (_, i) => validVin(i + 1));
    const fillerVins2 = Array.from({ length: 9 }, (_, i) => validVin(i + 10));

    const recording: RecordedRun = {
      source: "weller",
      day: DAY,
      runId: "wp-filter-conflict",
      pages: [
        ajaxPage(1, {
          number: 20,
          content:
            listingCard(101, "1HGCM82633A004352", "2014", "HONDA", "ACCORD") +
            fillerVins1
              .map((vin, i) => listingCard(200 + i, vin, "2018", "CHEVY", "MALIBU"))
              .join(""),
        }),
        ajaxPage(2, {
          number: 20,
          content:
            listingCard(102, "1HGCM82633A004352", "2015", "FORD", "FOCUS") +
            fillerVins2
              .map((vin, i) => listingCard(300 + i, vin, "2018", "CHEVY", "IMPALA"))
              .join(""),
        }),
      ],
    };

    const res = await Effect.runPromise(replayRecordedRun({ definition: source, recording }));

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.vehicles.length).toBe(18);
    expect(res.vehicles.some((v) => v.vehicle.vin === "1HGCM82633A004352")).toBe(false);
    expect(res.rejectedDetails.filter((r) => r.vin === "1HGCM82633A004352").length).toBe(2);
  });

  test("keeps newest availableDate and then highest listing ID for relisted identical cars across pages", async () => {
    const recording: RecordedRun = {
      source: "weller",
      day: DAY,
      runId: "wp-filter-relist",
      pages: [
        ajaxPage(1, {
          number: 4,
          content:
            listingCard(101, "1HGCM82633A004352", "2014", "HONDA", "ACCORD", "RED", "01/02/2025") +
            listingCard(301, "1FA6P8CFXH5100003", "2017", "FORD", "MUSTANG", "BLACK", "12/28/2026"),
        }),
        ajaxPage(2, {
          number: 4,
          content:
            listingCard(205, "1HGCM82633A004352", "2014", "HONDA", "ACCORD", "BLUE", "12/28/2026") +
            listingCard(302, "1FA6P8CFXH5100003", "2017", "FORD", "MUSTANG", "WHITE", "12/28/2026"),
        }),
      ],
    };

    const res = await Effect.runPromise(replayRecordedRun({ definition: DEMO_SOURCE, recording }));

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.vehicles.length).toBe(2);
    expect(res.rejectedDetails.length).toBe(0);

    const accord = res.vehicles.find((v) => v.vehicle.vin === "1HGCM82633A004352")?.vehicle;
    const mustang = res.vehicles.find((v) => v.vehicle.vin === "1FA6P8CFXH5100003")?.vehicle;

    expect(accord?.availableDate).toBe("2026-12-28");
    expect(accord?.detailsUrl).toBe("https://demo.example.com/listings/car-205/");
    expect(mustang?.detailsUrl).toBe("https://demo.example.com/listings/car-302/");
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
