import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import { EngineLimits } from "../engine/limits.ts";
import { inventoryVinWithCheckDigit, type IngestionDay } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { VPIC_DECODE_BATCH_URL } from "../platforms/hollanderstores.ts";
import { replayRecordedRun, type RecordedPageEntry, type RecordedRun } from "../testing/replay.ts";
import { THOROLDAUTO_SOURCE } from "./thoroldauto.ts";

const DAY: IngestionDay = "2026-12-29";
const THOROLD_SEARCH_URL = "https://thoroldon.hollanderstores.com/VehicleDealerSearch";

function syntheticValidVin(prefix8: string, suffix8: string): string {
  for (const check of "0123456789X") {
    const candidate = `${prefix8}${check}${suffix8}`;

    if (inventoryVinWithCheckDigit(candidate, "") === candidate) return candidate;
  }

  throw new Error(`No valid ISO 3779 check digit for ${prefix8}_${suffix8}.`);
}

function makeCardPage(bodyText: string, runId: string): RecordedPageEntry {
  return {
    envelope: {
      version: 1,
      source: "thoroldauto",
      day: DAY,
      runId,
      request: {
        method: "POST",
        url: THOROLD_SEARCH_URL,
        requestBody: "hdnChangeDisplay=card",
      },
      response: {
        status: 200,
        finalUrl: THOROLD_SEARCH_URL,
        headers: { "content-type": "text/html; charset=utf-8" },
      },
    },
    bodyText,
  };
}

function makeThoroldRecording(count: number): RecordedRun {
  const cards: string[] = [
    // Live-derived native-make card with CloudFront card photo
    [
      '<div class="individualPartHolder"><div class="partImageHolder">',
      "  <div><span> &#39;18 HONDA CR-V </span></div>",
      '  <div class="imageHolder"><img src="https://d1vnbry5hm94g5.cloudfront.net/OO/LQ/6U/OW/4-T.jpg" /></div>',
      "  <ul><li>VIN 2HKRW2H95JH149089</li></ul>",
      "  <ul><li>Stock# 6M2139</li></ul>",
      '  <div class="linkHolder"><a href="/VehicleDealerShowParts/2427/73108652">Parts</a></div>',
      "</div></div>",
    ].join("\n"),
    // Blank-make valid-VIN card decoded by NHTSA vPIC batch
    [
      '<div class="individualPartHolder"><div class="partImageHolder">',
      "  <div><span> &#39;19  CIVIC </span></div>",
      '  <div class="imageHolder"><img src="/Images/ImageNotAvailable_lessOld.png" /></div>',
      "  <ul><li>VIN 19XFC2F69KE019875</li></ul>",
      "  <ul><li>Stock# 6M2141</li></ul>",
      '  <div class="linkHolder"><a href="/VehicleDealerShowParts/2427/73108654">Parts</a></div>',
      "</div></div>",
    ].join("\n"),
    // Invalid ISO 3779 check-digit VIN -> rejected because requireVinCheckDigit: true
    [
      '<div class="individualPartHolder"><div class="partImageHolder">',
      "  <div><span> &#39;15 HONDA PILOT </span></div>",
      '  <div class="imageHolder"><img src="https://d1vnbry5hm94g5.cloudfront.net/Z6/PF/FP/C6/X-T.jpg" /></div>',
      "  <ul><li>VIN 5FNRL3H71AB058373</li></ul>",
      "  <ul><li>Stock# 6M2142</li></ul>",
      '  <div class="linkHolder"><a href="/VehicleDealerShowParts/2427/73108655">Parts</a></div>',
      "</div></div>",
    ].join("\n"),
  ];

  for (let i = cards.length; i < count; i += 1) {
    const vin = syntheticValidVin("2HGFC2F5", `KH${String(500000 + i)}`);

    cards.push(
      [
        '<div class="individualPartHolder"><div class="partImageHolder">',
        "  <div><span> &#39;19 HONDA CIVIC </span></div>",
        '  <div class="imageHolder"><img src="https://d1vnbry5hm94g5.cloudfront.net/LE/I6/EP/EF/N-T.jpg" /></div>',
        `  <ul><li>VIN ${vin}</li></ul>`,
        `  <ul><li>Stock# 6M${String(3000 + i)}</li></ul>`,
        `  <div class="linkHolder"><a href="/VehicleDealerShowParts/2427/${73000000 + i}">Parts</a></div>`,
        "</div></div>",
      ].join("\n"),
    );
  }

  const html = [
    "<!doctype html><html><body>",
    '<a href="/" class="hpdcLogo">Thorold Auto Parts</a>',
    `<p>Showing ${count} Vehicles in Inventory</p>`,
    cards.join("\n"),
    "</body></html>",
  ].join("\n");

  return {
    source: "thoroldauto",
    day: DAY,
    runId: "thoroldauto-unit-test",
    pages: [
      makeCardPage(html, "thoroldauto-unit-test"),
      {
        envelope: {
          version: 1,
          source: "thoroldauto",
          day: DAY,
          runId: "thoroldauto-unit-test",
          request: {
            method: "POST",
            url: VPIC_DECODE_BATCH_URL,
            requestBody: new URLSearchParams({
              format: "json",
              data: "19XFC2F69KE019875",
            }).toString(),
          },
          response: {
            status: 200,
            finalUrl: VPIC_DECODE_BATCH_URL,
            headers: { "content-type": "application/json; charset=utf-8" },
          },
        },
        bodyText: JSON.stringify({
          Count: 1,
          Results: [{ VIN: "19XFC2F69KE019875", Make: "HONDA", ErrorCode: "0" }],
        }),
      },
    ],
  };
}

describe("Thorold Auto Parts source module", () => {
  test("declares exact yard metadata, valid limits, and card-view start request", async () => {
    expect(THOROLDAUTO_SOURCE.source).toBe("thoroldauto");
    expect(THOROLDAUTO_SOURCE.yards.kind).toBe("static");

    if (THOROLDAUTO_SOURCE.yards.kind === "static") {
      expect(THOROLDAUTO_SOURCE.yards.yards).toHaveLength(1);
      expect(THOROLDAUTO_SOURCE.yards.yards[0]).toMatchObject({
        code: "thorold",
        name: "Thorold Auto Parts",
        operator: "Thorold Automotive Solutions",
        address: "1108 Beaverdams Road",
        city: "Thorold",
        state: "ON",
        stateName: "Ontario",
        postalCode: "L2V 3Y7",
        phone: "905-227-4118",
        email: "info@thoroldauto.com",
        websiteUrl: "https://thoroldauto.com/",
        initialMinimumCount: 304,
        service: { kind: "full_service" },
      });
    }

    const limits = await Effect.runPromise(
      EngineLimits.resolve(
        THOROLDAUTO_SOURCE.site.limits,
        THOROLDAUTO_SOURCE.site.sharedOriginGroup,
      ),
    );

    expect(limits.requestTimeoutMs).toBe(120_000);
    expect(limits.maxBodyBytes).toBe(50 * 1024 * 1024);

    const started = THOROLDAUTO_SOURCE.start();
    expect(started.pages).toHaveLength(1);
    expect(started.pages[0]).toMatchObject({
      key: "card::thorold",
      url: THOROLD_SEARCH_URL,
      method: "POST",
      body: "hdnChangeDisplay=card",
      followRedirects: false,
      streamBody: true,
      yardCode: "thorold",
    });
  });

  test("maps card fields, enforces ISO 3779 check-digit VINs, and decodes missing makes via vPIC", async () => {
    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: THOROLDAUTO_SOURCE,
        recording: makeThoroldRecording(310),
      }),
    );

    expect(res.requestsServed).toBe(2);
    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.vehicles).toHaveLength(309);
    expect(res.rejectedDetails).toHaveLength(1);
    expect(res.rejectedDetails[0]?.reason).toBe("invalid-vin");
    expect(res.rejectedDetails[0]?.context?.partialVin).toBe("5FNRL3H71AB058373");

    const byVin = new Map(res.vehicles.map((e) => [e.vehicle.vin, e.vehicle]));

    expect(byVin.get("2HKRW2H95JH149089")).toEqual({
      source: "thoroldauto",
      vin: "2HKRW2H95JH149089",
      year: 2018,
      make: "Honda",
      model: "CR-V",
      color: null,
      stockNumber: "6M2139",
      imageUrl: "https://d1vnbry5hm94g5.cloudfront.net/OO/LQ/6U/OW/4-T.jpg",
      availableDate: null,
      locationCode: "thorold",
      locationName: "Thorold Auto Parts",
      locationCity: "Thorold",
      state: "Ontario",
      stateAbbr: "ON",
      lat: 43.1044773,
      lng: -79.180971,
      section: null,
      row: null,
      space: null,
      detailsUrl: "https://thoroldon.hollanderstores.com/VehicleDealerShowParts/2427/73108652",
      partsUrl: "https://thoroldon.hollanderstores.com/VehicleDealerShowParts/2427/73108652",
      pricesUrl: null,
      engine: null,
      trim: null,
      transmission: null,
    });

    expect(byVin.get("19XFC2F69KE019875")).toMatchObject({
      make: "Honda",
      model: "CIVIC",
      imageUrl: null,
    });
  });

  test("holds thorold as owner-or-config-changed on logo mismatch", async () => {
    const wrongLogoHtml = [
      "<!doctype html><html><body>",
      '<a href="/" class="hpdcLogo">Some Other Yard</a>',
      "<p>Showing 0 Vehicles in Inventory</p>",
      "</body></html>",
    ].join("\n");

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: THOROLDAUTO_SOURCE,
        recording: {
          source: "thoroldauto",
          day: DAY,
          runId: "thoroldauto-wrong-logo",
          pages: [makeCardPage(wrongLogoHtml, "thoroldauto-wrong-logo")],
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(res.finalOutcome)) {
      const outcome = res.finalOutcome.outcomes[0];
      expect(outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)).toBe(true);

      if (outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)) {
        expect(outcome.reason).toBe("owner-or-config-changed");
      }
    }
  });
});
