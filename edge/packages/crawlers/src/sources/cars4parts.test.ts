import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import type { IngestionDay } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedPageEntry, type RecordedRun } from "../testing/replay.ts";
import { CARS4PARTS_SOURCE } from "./cars4parts.ts";

const DAY: IngestionDay = "2026-12-29";
const ORIGIN = "https://cars4parts.carzrus1.com";

function htmlPage(url: string, bodyText: string): RecordedPageEntry {
  return {
    envelope: {
      version: 1,
      source: "cars4parts",
      day: DAY,
      runId: "cars4parts-test",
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

function makeDetailHtml(opts: {
  readonly url: string;
  readonly title: string;
  readonly subHeading: string;
  readonly branch: string;
  readonly vin: string;
  readonly stock: string;
  readonly color: string;
}): string {
  return [
    "<!doctype html><html><head>",
    `<link rel="canonical" href="${opts.url}" />`,
    `<meta property="og:url" content="${opts.url}" />`,
    "</head><body>",
    `<div id="overview"><h1>${opts.title}</h1><h1>${opts.subHeading}</h1><p>Any parts you need.</p></div>`,
    `<div class="below_make"><ul><li><strong>VIN:</strong> ${opts.vin}</li><li><strong>Stock #:</strong> ${opts.stock}</li><li><strong>Exterior Color:</strong> ${opts.color}</li></ul><img src="${ORIGIN}/wp-content/uploads/car.jpg" /></div>`,
    `<ul class="quick-list"><li>${opts.branch}</li></ul>`,
    "</body></html>",
  ].join("");
}

describe("cars4parts unified-engine source", () => {
  test.each(["309-392-2000", "309-555-0100"])(
    "parses inventory makes, admin-ajax results, excludes retail, splits Heyworth vs Armington, and publishes with branch phone %s",
    async (phone) => {
      const inventoryHtml = [
        "<!doctype html><html><body>",
        `<form class="advSearch" data-domain="${ORIGIN}">`,
        '<input type="hidden" name="cps_use_ajax" value="1" />',
        '<select id="makemodel"><option value="">All</option><option value="Honda">Honda</option><option value="Ford">Ford</option></select>',
        "</form></body></html>",
      ].join("");

      const resultsUrl = `${ORIGIN}/wp-admin/admin-ajax.php?action=ajax_custom_search&cps_use_ajax=1&0.5`;
      const donorUrl = `${ORIGIN}/inventory/2014-honda-accord/`;
      const retailUrl = `${ORIGIN}/inventory/2018-ford-fusion/`;

      const resultsHtml = [
        '<div class="top-single-bar"></div><div class="hideOnSearch">',
        '<div class="result-car">',
        `<a class="result-car-link" href="${donorUrl}">car</a><a href="${donorUrl}">View Details</a>`,
        '<p class="vehicle-name">2014 Honda Accord</p>',
        `<p class="location-tag">Armington IL, Ph: ${phone}</p>`,
        '<p class="title-tag">Parting out</p>',
        '<p class="stock-inventory">Stock #: A100</p>',
        `<img src="${ORIGIN}/wp-content/uploads/car.jpg" />`,
        "</div>",
        '<div class="result-car">',
        `<a class="result-car-link" href="${retailUrl}">car</a><a href="${retailUrl}">View Details</a>`,
        '<p class="vehicle-name">2018 Ford Fusion</p>',
        `<p class="location-tag">Armington IL, Ph: ${phone}</p>`,
        '<p class="title-tag">For sale</p>',
        "</div>",
        '<p class="paging"><a href="javascript:manual_hashchange(\'#search/page-1/\')">1</a></p>',
        "</div>",
      ].join("");

      const recording: RecordedRun = {
        source: "cars4parts",
        day: DAY,
        runId: "cars4parts-test",
        pages: [
          htmlPage(`${ORIGIN}/inventory/`, inventoryHtml),
          htmlPage(resultsUrl, resultsHtml),
          htmlPage(
            donorUrl,
            makeDetailHtml({
              url: donorUrl,
              title: "2014 Honda Accord",
              subHeading: "Parting out 2014 Honda Accord",
              branch: `Armington IL, Ph: ${phone}`,
              vin: "1HGCM82633A100001",
              stock: "A100",
              color: "Silver",
            }),
          ),
          htmlPage(
            retailUrl,
            [
              "<!doctype html><html><head>",
              `<link rel="canonical" href="${retailUrl}" />`,
              `<meta property="og:url" content="${retailUrl}" />`,
              "</head><body>",
              '<div id="overview"><h1>2018 Ford Fusion</h1><h1>For Sale 2018 Ford Fusion</h1><p>Whole car.</p></div>',
              '<div class="below_make"><ul><li><strong>VIN:</strong> 1FA6P8CF5H5100003</li></ul></div>',
              `<ul class="quick-list"><li>Armington IL, Ph: ${phone}</li></ul>`,
              "</body></html>",
            ].join(""),
          ),
        ],
      };

      const res = await Effect.runPromise(
        replayRecordedRun({
          definition: CARS4PARTS_SOURCE,
          recording,
          wrapFetch: (baseFetch) => (input, init) => {
            const url = input instanceof URL ? input.href : input;

            return baseFetch(url.includes("admin-ajax.php") ? resultsUrl : url, init);
          },
        }),
      );

      expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
      expect(res.requestsServed).toBe(4);
      expect(res.vehicles.length).toBe(1);
      expect(res.vehicles[0]?.vehicle.locationCode).toBe("armington");
      expect(res.vehicles[0]?.vehicle.vin).toBe("1HGCM82633A100001");
      expect(res.vehicles[0]?.vehicle.stockNumber).toBe("A100");
      expect(res.vehicles[0]?.vehicle.color).toBe("Silver");

      expect(CARS4PARTS_SOURCE.site.userAgentProfile).toBe("bot");
      expect(CARS4PARTS_SOURCE.realVinConflictPolicy).toBe("quarantine-on-identity-mismatch");
      expect(CARS4PARTS_SOURCE.site.limits?.notReadMaxRatio?.value).toBe(0.1);

      if (ChunkRunOutcome.$is("Complete")(res.finalOutcome)) {
        const armington = res.finalOutcome.outcomes.find(
          (o) => VerifiedYardOutcomes.$is("AcceptedYard")(o) && o.yard.code === "armington",
        );

        expect(armington).toBeDefined();
        expect(res.finalOutcome.contactChecks).toEqual([
          {
            yard: "armington",
            name: "Carz R Us 1",
            changes:
              phone === "309-392-2000"
                ? []
                : [{ field: "phone", ours: "309-392-2000", theirs: phone }],
          },
        ]);
      }
    },
  );

  test("attaches stockNumber on rejected detail observations", async () => {
    const donorUrl = `${ORIGIN}/inventory/2014-honda-accord/`;

    const badDetailHtml = makeDetailHtml({
      url: donorUrl,
      title: "2014 Honda Accord",
      subHeading: "Parting out 2014 Honda Accord",
      branch: "Armington IL, Ph: 309-392-2000",
      vin: "BAD",
      stock: "A100",
      color: "Silver",
    });

    const outcome = await CARS4PARTS_SOURCE.read(
      {
        key: `cars4parts:detail:${donorUrl}`,
        kind: "detail",
        url: donorUrl,
        expectedMime: "text/html",
        yardCode: "armington",
      },
      {
        finalUrl: donorUrl,
        status: 200,
        fetchedAt: Date.now(),
        cache: { cfCacheStatus: null, ageSeconds: null },
        contentType: "text/html",
        bytes: badDetailHtml.length,
        body: badDetailHtml,
      },
      {
        state: {
          makes: ["Honda"],
          totalPages: 1,
          rowsByUrl: {
            [donorUrl]: {
              ymm: "2014 Honda Accord",
              branchLabel: "Armington IL, Ph: 309-392-2000",
              branch: "armington",
              stock: "A100",
              image: null,
            },
          },
        },
      },
    );

    expect(outcome.rejected?.length).toBe(1);
    expect(outcome.rejected?.[0]?.context?.stockNumber).toBe("A100");
    expect(outcome.rejected?.[0]?.context?.detailsUrl).toBe(donorUrl);
  });

  test("passes detailsUrl and extraVins when a detail page reports conflicting VINs", async () => {
    const donorUrl = `${ORIGIN}/inventory/2014-honda-accord-conflict/`;

    const conflictHtml = [
      "<!doctype html><html><head>",
      `<link rel="canonical" href="${donorUrl}" />`,
      `<meta property="og:url" content="${donorUrl}" />`,
      "</head><body>",
      '<div id="overview"><h1>2014 Honda Accord</h1><h1>Parting out 2014 Honda Accord</h1><p>Any parts you need. VIN: 1FA6P8CF5H5100003</p></div>',
      '<div class="below_make"><ul><li><strong>VIN:</strong> 1HGCM82633A100001</li><li><strong>Stock #:</strong> A101</li></ul></div>',
      '<ul class="quick-list"><li>Armington IL, Ph: 309-392-2000</li></ul>',
      "</body></html>",
    ].join("");

    const outcome = await CARS4PARTS_SOURCE.read(
      {
        key: `cars4parts:detail:${donorUrl}`,
        kind: "detail",
        url: donorUrl,
        expectedMime: "text/html",
        yardCode: "armington",
      },
      {
        finalUrl: donorUrl,
        status: 200,
        fetchedAt: Date.now(),
        cache: { cfCacheStatus: null, ageSeconds: null },
        contentType: "text/html",
        bytes: conflictHtml.length,
        body: conflictHtml,
      },
      {
        state: {
          makes: ["Honda"],
          totalPages: 1,
          rowsByUrl: {
            [donorUrl]: {
              ymm: "2014 Honda Accord",
              branchLabel: "Armington IL, Ph: 309-392-2000",
              branch: "armington",
              stock: "A101",
              image: null,
            },
          },
        },
      },
    );

    expect(outcome.rejected?.length).toBe(1);
    expect(outcome.rejected?.[0]?.vin).toBe("1FA6P8CF5H5100003");
    expect(outcome.rejected?.[0]?.context?.detailsUrl).toBe(donorUrl);
    expect(outcome.rejected?.[0]?.context?.extraVins).toEqual(["1HGCM82633A100001"]);
  });
});
