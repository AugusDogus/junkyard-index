import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import type { IngestionDay } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedPageEntry, type RecordedRun } from "../testing/replay.ts";
import { TRITOWN_SOURCE } from "./tritown.ts";

const DAY: IngestionDay = "2026-12-29";
const ORIGIN = "https://tritownautosalvage.com";

function page(url: string, contentType: string, bodyText: string): RecordedPageEntry {
  return {
    envelope: {
      version: 1,
      source: "tritown",
      day: DAY,
      runId: "tritown-test",
      request: { method: "GET", url, requestBody: null },
      response: {
        status: 200,
        finalUrl: url,
        headers: { "content-type": contentType },
      },
    },
    bodyText,
  };
}

const CONTEXT_HTML = [
  "<!doctype html><html><body>",
  "<p>Tri Town Auto Salvage 865 Milton Grove Rd Mount Joy, PA 17552 717-409-5279</p>",
  "<p>The list below represents the most up to date inventory at our location in Mount Joy.</p>",
  `<script>var wpcm = {"ajax_url_get_vehicles":"${ORIGIN}/?wpcm-ajax=get_vehicle_results"};</script>`,
  '<input id="wpcm-listings-nonce" value="a1b2c3d4e5" />',
  '<select name="make"><option value="0">All</option><option value="1">Chevrolet</option><option value="2">Honda</option></select>',
  '<select id="wpcm-sort"><option value="power_kw-asc">Sort</option></select>',
  "</body></html>",
].join("");

const TRITOWN_LOW_FLOOR =
  TRITOWN_SOURCE.yards.kind === "static"
    ? {
        ...TRITOWN_SOURCE,
        yards: {
          kind: "static" as const,
          yards: TRITOWN_SOURCE.yards.yards.map((y) => ({ ...y, initialMinimumCount: 1 })),
        },
      }
    : TRITOWN_SOURCE;

describe("tritown unified-engine source", () => {
  test("reads /cars/ once, paginates wpcm-ajax, maps make aliases, enforces 156 floor, and rejects trashed URLs", async () => {
    if (TRITOWN_SOURCE.yards.kind === "static") {
      expect(TRITOWN_SOURCE.yards.yards[0]?.initialMinimumCount).toBe(156);
    }

    expect(TRITOWN_SOURCE.site.limits?.notReadMaxRatio?.value).toBe(0.1);

    const ajaxUrl1 = `${ORIGIN}/?wpcm-ajax=get_vehicle_results&nonce=a1b2c3d4e5&page=1&sort=power_kw-asc`;
    const ajaxUrl2 = `${ORIGIN}/?wpcm-ajax=get_vehicle_results&nonce=a1b2c3d4e5&page=2&sort=power_kw-asc`;

    const page1Listings = [
      `<li class="wpcm-listings-item"><a href="${ORIGIN}/vehicle/2014-chevy-cruze/">`,
      `<img class="wpcm-listings-item-image" data-src="${ORIGIN}/wp-content/uploads/2026/12/cruze.jpg" />`,
      "<h3>2014 Chevy Cruze</h3>",
      "<p>Row 12 Vin# 1HGCM82633A004352</p></a></li>",
      `<li class="wpcm-listings-item"><a href="${ORIGIN}/vehicle/2015-honda-accord/">`,
      "<h3>2015 Honda Accord</h3>",
      "<p>Row 2 Vin# 4T1BF1FK0EU100004</p></a></li>",
      `<li class="wpcm-listings-item"><a href="${ORIGIN}/vehicle/2016-honda-pilot/">`,
      "<h3>2016 Honda Pilot</h3>",
      "<p>Row 3 Vin# 1N4AL3AP0DC100005</p></a></li>",
      `<li class="wpcm-listings-item"><a href="${ORIGIN}/vehicle/2017-chevy-malibu/">`,
      "<h3>2017 Chevy Malibu</h3>",
      "<p>Row 5 Vin# 1G1ZB5ST8LF900001</p></a></li>",
      `<li class="wpcm-listings-item"><a href="${ORIGIN}/vehicle/2018-chevy-impala/">`,
      "<h3>2018 Chevy Impala</h3>",
      "<p>Row 6 Vin# 1G1ZB5STXLF900002</p></a></li>",
    ].join("");

    const page2Listings = [
      `<li class="wpcm-listings-item"><a href="${ORIGIN}/vehicle/2018-chevy-spark/">`,
      "<h3>2018 Chevy Spark</h3>",
      "<p>Row 7 Vin# 1G1ZB5ST1LF900003</p></a></li>",
      `<li class="wpcm-listings-item"><a href="${ORIGIN}/vehicle/2018-honda-fit/">`,
      "<h3>2018 Honda Fit</h3>",
      "<p>Row 8 Vin# 1G1ZB5ST3LF900004</p></a></li>",
      `<li class="wpcm-listings-item"><a href="${ORIGIN}/vehicle/2018-honda-crv/">`,
      "<h3>2018 Honda CRV</h3>",
      "<p>Row 9 Vin# 1G1ZB5ST5LF900005</p></a></li>",
      `<li class="wpcm-listings-item"><a href="${ORIGIN}/vehicle/2018-honda-odyssey/">`,
      "<h3>2018 Honda Odyssey</h3>",
      "<p>Row 10 Vin# 1G1ZB5ST7LF900006</p></a></li>",
      `<li class="wpcm-listings-item"><a href="${ORIGIN}/vehicle/2015-honda-civic__trashed/">`,
      "<h3>2015 Honda Civic</h3>",
      "<p>Row 4 Vin# 1FA6P8CFXH5100003</p></a></li>",
    ].join("");

    const recording: RecordedRun = {
      source: "tritown",
      day: DAY,
      runId: "tritown-test",
      pages: [
        page(`${ORIGIN}/cars/`, "text/html; charset=UTF-8", CONTEXT_HTML),
        page(
          ajaxUrl1,
          "application/json; charset=UTF-8",
          JSON.stringify({
            listings: page1Listings,
            pagination:
              '<span class="page-numbers current">1</span><a data-page="2">2</a><a class="next" data-page="next">Next</a>',
          }),
        ),
        page(
          ajaxUrl2,
          "application/json; charset=UTF-8",
          JSON.stringify({
            listings: page2Listings,
            pagination:
              '<a class="prev" data-page="prev">Prev</a><a data-page="1">1</a><span class="page-numbers current">2</span>',
          }),
        ),
      ],
    };

    const res = await Effect.runPromise(
      replayRecordedRun({ definition: TRITOWN_LOW_FLOOR, recording }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.requestsServed).toBe(3);
    expect(res.vehicles.length).toBe(9);
    expect(res.rejectedDetails.length).toBe(1);
    expect(res.vehicles[0]?.vehicle.make).toBe("Chevrolet");
    expect(res.vehicles[0]?.vehicle.row).toBe("12");
    expect(res.vehicles[0]?.vehicle.imageUrl).toBe(
      `${ORIGIN}/wp-content/uploads/2026/12/cruze.jpg`,
    );
  });

  test("fails closed when a later page repeats a donor listing from an earlier page", async () => {
    const ajaxUrl1 = `${ORIGIN}/?wpcm-ajax=get_vehicle_results&nonce=a1b2c3d4e5&page=1&sort=power_kw-asc`;
    const ajaxUrl2 = `${ORIGIN}/?wpcm-ajax=get_vehicle_results&nonce=a1b2c3d4e5&page=2&sort=power_kw-asc`;

    const card = (slug: string, title: string, vin: string) =>
      `<li class="wpcm-listings-item"><a href="${ORIGIN}/vehicle/${slug}/"><h3>${title}</h3><p>Row 1 Vin# ${vin}</p></a></li>`;

    const page1Listings = [
      card("2014-chevy-cruze", "2014 Chevy Cruze", "1HGCM82633A004352"),
      card("2015-honda-accord", "2015 Honda Accord", "4T1BF1FK0EU100004"),
      card("2016-honda-pilot", "2016 Honda Pilot", "1N4AL3AP0DC100005"),
      card("2017-chevy-malibu", "2017 Chevy Malibu", "1G1ZB5ST8LF900001"),
      card("2018-honda-civic", "2018 Honda Civic", "1FA6P8CFXH5100003"),
    ].join("");

    // Page 2 repeats 2014-chevy-cruze from page 1.
    const page2Listings = card("2014-chevy-cruze", "2014 Chevy Cruze", "1HGCM82633A004352");

    const recording: RecordedRun = {
      source: "tritown",
      day: DAY,
      runId: "tritown-dup-page",
      pages: [
        page(`${ORIGIN}/cars/`, "text/html; charset=UTF-8", CONTEXT_HTML),
        page(
          ajaxUrl1,
          "application/json; charset=UTF-8",
          JSON.stringify({
            listings: page1Listings,
            pagination:
              '<span class="page-numbers current">1</span><a data-page="2">2</a><a class="next" data-page="next">Next</a>',
          }),
        ),
        page(
          ajaxUrl2,
          "application/json; charset=UTF-8",
          JSON.stringify({
            listings: page2Listings,
            pagination:
              '<a class="prev" data-page="prev">Prev</a><a data-page="1">1</a><span class="page-numbers current">2</span>',
          }),
        ),
      ],
    };

    const res = await Effect.runPromise(
      replayRecordedRun({ definition: TRITOWN_LOW_FLOOR, recording }),
    );

    expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(res.finalOutcome)) {
      const held = res.finalOutcome.outcomes.find(VerifiedYardOutcomes.$is("KeptYard"));

      expect(held?.detail).toContain("repeated donor listing");
    }
  });

  test("fails closed when a non-terminal page is short", async () => {
    const ajaxUrl = `${ORIGIN}/?wpcm-ajax=get_vehicle_results&nonce=a1b2c3d4e5&page=1&sort=power_kw-asc`;

    const recording: RecordedRun = {
      source: "tritown",
      day: DAY,
      runId: "tritown-short",
      pages: [
        page(`${ORIGIN}/cars/`, "text/html; charset=UTF-8", CONTEXT_HTML),
        page(
          ajaxUrl,
          "application/json; charset=UTF-8",
          JSON.stringify({
            listings: `<li class="wpcm-listings-item"><a href="${ORIGIN}/vehicle/2014-chevy-cruze/"><h3>2014 Chevy Cruze</h3><p>Row 1 Vin 1HGCM82633A100001</p></a></li>`,
            pagination:
              '<span class="page-numbers current">1</span><a data-page="2">2</a><a class="next" data-page="next">Next</a>',
          }),
        ),
      ],
    };

    const res = await Effect.runPromise(
      replayRecordedRun({ definition: TRITOWN_SOURCE, recording }),
    );

    expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(res.finalOutcome)) {
      expect(res.finalOutcome.outcomes.some(VerifiedYardOutcomes.$is("KeptYard"))).toBe(true);
    }
  });
});
