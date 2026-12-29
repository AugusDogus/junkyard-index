import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import type { IngestionDay } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedPageEntry, type RecordedRun } from "../testing/replay.ts";
import { ROHNER_SOURCE } from "./rohner.ts";

const DAY: IngestionDay = "2026-12-29";
const ORIGIN = "https://rohnersautoparts.com";

function htmlPage(url: string, bodyText: string): RecordedPageEntry {
  return {
    envelope: {
      version: 1,
      source: "rohner",
      day: DAY,
      runId: "rohner-test",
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

describe("rohner unified-engine source", () => {
  test("crawls WooCommerce Vehicles catalog and details, skips component photos, and excludes sold-rebuilder", async () => {
    const donorUrl = `${ORIGIN}/shop/aa0001/`;
    const soldUrl = `${ORIGIN}/shop/aa0002/`;

    const catalogHtml = [
      "<!doctype html><html><body>",
      '<p class="woocommerce-result-count">Showing 1–2 of 2 results</p>',
      '<ul class="products">',
      `<li class="product product_cat-vehicles"><a href="${donorUrl}"><h2 class="woocommerce-loop-product__title">2014 Honda Accord (AA0001)</h2></a></li>`,
      `<li class="product product_cat-vehicles"><a href="${soldUrl}"><h2 class="woocommerce-loop-product__title">2017 Ford Fusion (AA0002) SOLD-REBUILDER</h2></a></li>`,
      "</ul>",
      '<nav class="woocommerce-pagination"><span aria-current="page" class="page-numbers current">1</span></nav>',
      "</body></html>",
    ].join("");

    const donorHtml = [
      "<!doctype html><html><head>",
      "<title>2014 Honda Accord (AA0001)</title>",
      `<link rel="canonical" href="${donorUrl}" />`,
      `<meta property="og:url" content="${donorUrl}" />`,
      "</head><body>",
      '<div class="summary entry-summary">',
      '<h1 class="product_title">2014 Honda Accord (AA0001)</h1>',
      '<div class="woocommerce-product-details__short-description">Year: 2014<br/>Make: Honda<br/>Model: Accord<br/>VIN: 1HGCM82633A100001<br/>Color: BLUE<br/>Engine: 2.4L<br/>Transmission: Auto</div>',
      '<span class="sku">AA0001</span>',
      `<span class="posted_in"><a href="${ORIGIN}/product-category/vehicles/">Vehicles</a></span>`,
      "</div>",
      '<div class="woocommerce-product-gallery">',
      `<img alt="headlight assembly" src="${ORIGIN}/wp-content/uploads/headlight.jpg" />`,
      `<img alt="2014 Honda Accord" data-src="${ORIGIN}/wp-content/uploads/aa0001.jpg" />`,
      "</div></body></html>",
    ].join("");

    const soldHtml = [
      "<!doctype html><html><head>",
      "<title>2017 Ford Fusion (AA0002) SOLD-REBUILDER</title>",
      `<link rel="canonical" href="${soldUrl}" />`,
      `<meta property="og:url" content="${soldUrl}" />`,
      "</head><body>",
      '<div class="summary entry-summary">',
      '<h1 class="product_title">2017 Ford Fusion (AA0002) SOLD-REBUILDER</h1>',
      '<div class="woocommerce-product-details__short-description">Year: 2017<br/>Make: Ford<br/>Model: Fusion<br/>VIN: 1FA6P8CF5H5100003</div>',
      `<span class="posted_in"><a href="${ORIGIN}/product-category/vehicles/">Vehicles</a></span>`,
      "</div></body></html>",
    ].join("");

    const recording: RecordedRun = {
      source: "rohner",
      day: DAY,
      runId: "rohner-test",
      pages: [
        htmlPage(`${ORIGIN}/shop/?product-categories=vehicles`, catalogHtml),
        htmlPage(donorUrl, donorHtml),
        htmlPage(soldUrl, soldHtml),
      ],
    };

    const res = await Effect.runPromise(
      replayRecordedRun({ definition: ROHNER_SOURCE, recording }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.requestsServed).toBe(3);
    expect(res.vehicles.length).toBe(1);
    expect(res.vehicles[0]?.vehicle.vin).toBe("1HGCM82633A100001");
    expect(res.vehicles[0]?.vehicle.color).toBe("Blue");
    expect(res.vehicles[0]?.vehicle.imageUrl).toBe(`${ORIGIN}/wp-content/uploads/aa0001.jpg`);

    if (ChunkRunOutcome.$is("Complete")(res.finalOutcome)) {
      expect(res.finalOutcome.outcomes.some(VerifiedYardOutcomes.$is("AcceptedYard"))).toBe(true);
    }
  });
});
