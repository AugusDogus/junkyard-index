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

const ROHNER_LOW_FLOOR =
  ROHNER_SOURCE.yards.kind === "static"
    ? {
        ...ROHNER_SOURCE,
        yards: {
          kind: "static" as const,
          yards: ROHNER_SOURCE.yards.yards.map((y) => ({ ...y, initialMinimumCount: 1 })),
        },
      }
    : ROHNER_SOURCE;

describe("rohner unified-engine source", () => {
  test("crawls WooCommerce Vehicles catalog and details, enforces 95 floor, skips component photos, and excludes sold-rebuilder", async () => {
    if (ROHNER_SOURCE.yards.kind === "static") {
      expect(ROHNER_SOURCE.yards.yards[0]?.initialMinimumCount).toBe(95);
    }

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
      replayRecordedRun({ definition: ROHNER_LOW_FLOOR, recording }),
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

  test("holds the yard on an HTTP 200 maintenance detail page missing WooCommerce product summary", async () => {
    const donorUrl = `${ORIGIN}/shop/aa0001/`;

    const catalogHtml = [
      "<!doctype html><html><body>",
      '<p class="woocommerce-result-count">Showing 1–1 of 1 results</p>',
      '<ul class="products">',
      `<li class="product product_cat-vehicles"><a href="${donorUrl}"><h2 class="woocommerce-loop-product__title">2014 Honda Accord (AA0001)</h2></a></li>`,
      "</ul>",
      '<nav class="woocommerce-pagination"><span aria-current="page" class="page-numbers current">1</span></nav>',
      "</body></html>",
    ].join("");

    const maintenanceHtml =
      "<!doctype html><html><head><title>Scheduled Maintenance</title></head><body><h1>Site temporarily under maintenance</h1></body></html>";

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: ROHNER_LOW_FLOOR,
        recording: {
          source: "rohner",
          day: DAY,
          runId: "rohner-maintenance",
          pages: [
            htmlPage(`${ORIGIN}/shop/?product-categories=vehicles`, catalogHtml),
            htmlPage(donorUrl, maintenanceHtml),
          ],
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(res.finalOutcome)) {
      const held = res.finalOutcome.outcomes.find(VerifiedYardOutcomes.$is("KeptYard"));

      expect(held?.detail).toContain("missing WooCommerce product summary");
      expect(
        res.finalOutcome.outcomes.every((o) => !VerifiedYardOutcomes.$is("AcceptedYard")(o)),
      ).toBe(true);
    }
  });

  test("attaches stockNumber on rejected detail observations so matching live prior cars are preserved", async () => {
    const badVinUrl = `${ORIGIN}/shop/aa0009/`;

    const makeDetail = (url: string, title: string, sku: string, vin: string) =>
      [
        "<!doctype html><html><head>",
        `<title>${title}</title>`,
        `<link rel="canonical" href="${url}" />`,
        `<meta property="og:url" content="${url}" />`,
        "</head><body>",
        '<div class="summary entry-summary">',
        `<h1 class="product_title">${title}</h1>`,
        `<div class="woocommerce-product-details__short-description">Year: 2015<br/>Make: Ford<br/>Model: Focus<br/>VIN: ${vin}</div>`,
        `<span class="sku">${sku}</span>`,
        `<span class="posted_in"><a href="${ORIGIN}/product-category/vehicles/">Vehicles</a></span>`,
        "</div></body></html>",
      ].join("");

    const priorBadVinCar = {
      source: "rohner" as const,
      vin: "1FA6P8CF5H5100003",
      year: 2015,
      make: "Ford",
      model: "Focus",
      color: null,
      stockNumber: "AA0009",
      imageUrl: null,
      availableDate: null,
      locationCode: "willmar",
      locationName: "Rohner's Auto Parts, Inc.",
      locationCity: "Willmar",
      state: "Minnesota",
      stateAbbr: "MN",
      lat: 45.2116768,
      lng: -95.06669989999999,
      section: null,
      row: null,
      space: null,
      detailsUrl: badVinUrl,
      partsUrl: null,
      pricesUrl: null,
      engine: null,
      trim: null,
      transmission: null,
    };

    // Include 9 good vehicles + 1 bad-VIN rejection (10% <= 10% unsettled cap).
    const goodIds = [1, 2, 3, 4, 5, 6, 7, 8, 10] as const;
    const urls = goodIds.map((n) => `${ORIGIN}/shop/aa${String(n).padStart(4, "0")}/`);

    const multiCatalog = [
      "<!doctype html><html><body>",
      '<p class="woocommerce-result-count">Showing 1–10 of 10 results</p>',
      '<ul class="products">',
      ...urls.map((u, i) => {
        const sku = `AA${String(goodIds[i] ?? 0).padStart(4, "0")}`;

        return `<li class="product product_cat-vehicles"><a href="${u}"><h2 class="woocommerce-loop-product__title">2015 Ford Focus (${sku})</h2></a></li>`;
      }),
      `<li class="product product_cat-vehicles"><a href="${badVinUrl}"><h2 class="woocommerce-loop-product__title">2015 Ford Focus (AA0009)</h2></a></li>`,
      "</ul>",
      '<nav class="woocommerce-pagination"><span aria-current="page" class="page-numbers current">1</span></nav>',
      "</body></html>",
    ].join("");

    const goodVins = [
      "1HGCM82633A100001",
      "4T1BF1FK5EU100004",
      "1N4AL3AP8DC100005",
      "1G1ZB5ST8LF900001",
      "1G1ZB5STXLF900002",
      "1G1ZB5ST1LF900003",
      "1G1ZB5ST3LF900004",
      "1G1ZB5ST5LF900005",
      "1G1ZB5ST7LF900006",
    ] as const;

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: ROHNER_LOW_FLOOR,
        priorState: {
          priorCountsByYard: new Map([["willmar", 10]]),
          priorVehiclesByYard: new Map([["willmar", [priorBadVinCar]]]),
        },
        recording: {
          source: "rohner",
          day: DAY,
          runId: "rohner-reject-stock",
          pages: [
            htmlPage(`${ORIGIN}/shop/?product-categories=vehicles`, multiCatalog),
            ...urls.map((u, i) => {
              const sku = `AA${String(goodIds[i] ?? 0).padStart(4, "0")}`;

              return htmlPage(u, makeDetail(u, `2015 Ford Focus (${sku})`, sku, goodVins[i] ?? ""));
            }),
            htmlPage(badVinUrl, makeDetail(badVinUrl, "2015 Ford Focus (AA0009)", "AA0009", "BAD")),
          ],
        },
      }),
    );

    expect(ROHNER_SOURCE.realVinConflictPolicy).toBe("quarantine-on-identity-mismatch");
    expect(ROHNER_SOURCE.site.limits?.notReadMaxRatio?.value).toBe(0.1);
    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.rejectedDetails.length).toBe(1);
    expect(res.rejectedDetails[0]?.context?.stockNumber).toBe("AA0009");
    expect(res.rejectedDetails[0]?.context?.detailsUrl).toBe(badVinUrl);

    if (ChunkRunOutcome.$is("Complete")(res.finalOutcome)) {
      const accepted = res.finalOutcome.outcomes.find(VerifiedYardOutcomes.$is("AcceptedYard"));

      expect(accepted?.keptVehicles.map((k) => k.vin)).toEqual(["1FA6P8CF5H5100003"]);
    }
  });

  test("passes detailsUrl and extraVins on multi-VIN rejected details so matching live VINs quarantine", async () => {
    const conflictUrl = `${ORIGIN}/shop/aa0099/`;

    const multiVinDetail = [
      "<!doctype html><html><head>",
      "<title>2015 Ford Focus (AA0099)</title>",
      `<link rel="canonical" href="${conflictUrl}" />`,
      `<meta property="og:url" content="${conflictUrl}" />`,
      "</head><body>",
      '<div class="summary entry-summary">',
      '<h1 class="product_title">2015 Ford Focus (AA0099)</h1>',
      '<div class="woocommerce-product-details__short-description">Year: 2015<br/>Make: Ford<br/>Model: Focus<br/>VIN: 1HGCM82633A100001<br/>VIN: 1FA6P8CF5H5100003</div>',
      '<span class="sku">AA0099</span>',
      `<span class="posted_in"><a href="${ORIGIN}/product-category/vehicles/">Vehicles</a></span>`,
      "</div></body></html>",
    ].join("");

    const outcome = await ROHNER_SOURCE.read(
      {
        key: `rohner:detail:${conflictUrl}`,
        kind: "detail",
        url: conflictUrl,
        expectedMime: "text/html",
        yardCode: "willmar",
      },
      {
        finalUrl: conflictUrl,
        status: 200,
        fetchedAt: Date.now(),
        cache: { cfCacheStatus: null, ageSeconds: null },
        contentType: "text/html",
        bytes: multiVinDetail.length,
        body: multiVinDetail,
      },
      {
        state: {
          expectedTotal: 1,
          cardsByUrl: {
            [conflictUrl]: {
              id: "aa0099",
              url: conflictUrl,
              titles: ["2015 Ford Focus (AA0099)"],
              imageClaims: [],
            },
          },
        },
      },
    );

    expect(outcome.rejected?.length).toBe(1);
    expect(outcome.rejected?.[0]?.vin).toBe("1HGCM82633A100001");
    expect(outcome.rejected?.[0]?.context?.detailsUrl).toBe(conflictUrl);
    expect(outcome.rejected?.[0]?.context?.extraVins).toEqual(["1FA6P8CF5H5100003"]);
  });

  test("holds the yard when catalog page 4 repeats catalog page 3 product URLs", async () => {
    const catalogUrl = (p: number) =>
      p === 1
        ? `${ORIGIN}/shop/?product-categories=vehicles`
        : `${ORIGIN}/shop/page/${p}/?product-categories=vehicles`;

    const makeCards = (startIdx: number) =>
      Array.from({ length: 24 }, (_, offset) => {
        const num = String(startIdx + offset).padStart(4, "0");

        return `<li class="product product_cat-vehicles"><a href="${ORIGIN}/shop/aa${num}/"><h2 class="woocommerce-loop-product__title">2015 Ford Focus (AA${num})</h2></a></li>`;
      }).join("");

    const makeCatalogPage = (p: number, cardStart: number) => {
      const first = (p - 1) * 24 + 1;
      const last = p * 24;

      const navLinks = [
        p > 1 ? `<a class="prev page-numbers" href="${catalogUrl(p - 1)}">&larr;</a>` : "",
        ...[1, 2, 3, 4].map((n) =>
          n === p
            ? `<span aria-current="page" class="page-numbers current">${n}</span>`
            : `<a class="page-numbers" href="${catalogUrl(n)}">${n}</a>`,
        ),
        p < 4 ? `<a class="next page-numbers" href="${catalogUrl(p + 1)}">&rarr;</a>` : "",
      ].join("");

      return [
        "<!doctype html><html><body>",
        `<p class="woocommerce-result-count">Showing ${first}–${last} of 96 results</p>`,
        `<ul class="products">${makeCards(cardStart)}</ul>`,
        `<nav class="woocommerce-pagination">${navLinks}</nav>`,
        "</body></html>",
      ].join("");
    };

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: ROHNER_SOURCE,
        recording: {
          source: "rohner",
          day: DAY,
          runId: "rohner-repeat-page",
          pages: [
            htmlPage(catalogUrl(1), makeCatalogPage(1, 1)),
            htmlPage(catalogUrl(2), makeCatalogPage(2, 25)),
            htmlPage(catalogUrl(3), makeCatalogPage(3, 49)),
            // Page 4 repeats page 3's 24 product URLs instead of 73..96.
            htmlPage(catalogUrl(4), makeCatalogPage(4, 49)),
          ],
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);
    expect(res.vehicles.length).toBe(0);

    if (ChunkRunOutcome.$is("Failed")(res.finalOutcome)) {
      const held = res.finalOutcome.outcomes.find(VerifiedYardOutcomes.$is("KeptYard"));

      expect(held?.detail).toContain("repeated product URL");
      expect(
        res.finalOutcome.outcomes.every((o) => !VerifiedYardOutcomes.$is("AcceptedYard")(o)),
      ).toBe(true);
    }
  });
});
