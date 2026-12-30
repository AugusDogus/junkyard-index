import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import { EngineLimits } from "../engine/limits.ts";
import { inventoryVinWithCheckDigit, type IngestionDay } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { VPIC_DECODE_BATCH_URL } from "../platforms/hollanderstores.ts";
import { replayRecordedRun, type RecordedPageEntry, type RecordedRun } from "../testing/replay.ts";
import { PAULTHIN_SOURCE } from "./paulthin.ts";

const DAY: IngestionDay = "2026-12-30";
const PAULTHIN_SEARCH_URL = "https://paulthin.hollanderstores.com/VehicleDealerSearch";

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
      source: "paulthin",
      day: DAY,
      runId,
      request: {
        method: "POST",
        url: PAULTHIN_SEARCH_URL,
        requestBody: "hdnChangeDisplay=card",
      },
      response: {
        status: 200,
        finalUrl: PAULTHIN_SEARCH_URL,
        headers: { "content-type": "text/html; charset=utf-8" },
      },
    },
    bodyText,
  };
}

function makePaulthinRecording(count: number): RecordedRun {
  const cards: string[] = [
    // Live-derived native-make card with CloudFront card photo
    [
      '<div class="individualPartHolder"><div class="partImageHolder">',
      "  <div><span> &#39;06 TOYOTA SIENNA </span></div>",
      '  <div class="imageHolder"><img src="https://d1vnbry5hm94g5.cloudfront.net/7B/N6/C2/Q2/P-T.jpg" /></div>',
      "  <ul><li>VIN 5TDZA22C26S539670</li></ul>",
      "  <ul><li>Stock# R5210</li></ul>",
      '  <div class="linkHolder"><a href="/VehicleDealerShowParts/8568/73139385">View Parts</a></div>',
      "</div></div>",
    ].join("\n"),
    // Live-derived blank-make valid-VIN card decoded by NHTSA vPIC batch with placeholder photo
    [
      '<div class="individualPartHolder"><div class="partImageHolder">',
      "  <div><span> &#39;13  RAM1500 </span></div>",
      '  <div class="imageHolder"><img src="/Images/ImageNotAvailable_lessOld.png" /></div>',
      "  <ul><li>VIN 1C6RR7FG6DS613588</li></ul>",
      "  <ul><li>Stock# R5200</li></ul>",
      '  <div class="linkHolder"><a href="/VehicleDealerShowParts/8568/73135059">View Parts</a></div>',
      "</div></div>",
    ].join("\n"),
    // Live-derived invalid ISO 3779 check-digit VIN -> rejected because requireVinCheckDigit: true
    [
      '<div class="individualPartHolder"><div class="partImageHolder">',
      "  <div><span> &#39;07 PONTIAC G6 </span></div>",
      '  <div class="imageHolder"><img src="https://d1vnbry5hm94g5.cloudfront.net/M3/UK/BR/QY/K-T.jpg" /></div>',
      "  <ul><li>VIN 1G2ZM187874160491</li></ul>",
      "  <ul><li>Stock# R4940</li></ul>",
      '  <div class="linkHolder"><a href="/VehicleDealerShowParts/8568/73100001">View Parts</a></div>',
      "</div></div>",
    ].join("\n"),
  ];

  for (let i = cards.length; i < count; i += 1) {
    const vin = syntheticValidVin("5TDZA22C", `6S${String(540000 + i)}`);

    cards.push(
      [
        '<div class="individualPartHolder"><div class="partImageHolder">',
        "  <div><span> &#39;06 TOYOTA SIENNA </span></div>",
        '  <div class="imageHolder"><img src="https://d1vnbry5hm94g5.cloudfront.net/7B/N6/C2/Q2/P-T.jpg" /></div>',
        `  <ul><li>VIN ${vin}</li></ul>`,
        `  <ul><li>Stock# R${String(6000 + i)}</li></ul>`,
        `  <div class="linkHolder"><a href="/VehicleDealerShowParts/8568/${73000000 + i}">View Parts</a></div>`,
        "</div></div>",
      ].join("\n"),
    );
  }

  const html = [
    "<!doctype html><html><body>",
    '<a href="/" class="hpdcLogo">Paul&#39;s Auto Yard TH</a>',
    `<p>Showing ${count} Vehicles in Inventory</p>`,
    cards.join("\n"),
    "</body></html>",
  ].join("\n");

  return {
    source: "paulthin",
    day: DAY,
    runId: "paulthin-unit-test",
    pages: [
      makeCardPage(html, "paulthin-unit-test"),
      {
        envelope: {
          version: 1,
          source: "paulthin",
          day: DAY,
          runId: "paulthin-unit-test",
          request: {
            method: "POST",
            url: VPIC_DECODE_BATCH_URL,
            requestBody: new URLSearchParams({
              format: "json",
              data: "1C6RR7FG6DS613588",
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
          Results: [{ VIN: "1C6RR7FG6DS613588", Make: "RAM", ErrorCode: "0" }],
        }),
      },
    ],
  };
}

describe("Paul's Auto Yard - Terre Haute source module", () => {
  test("declares exact yard metadata, valid limits, and card-view start request", async () => {
    expect(PAULTHIN_SOURCE.source).toBe("paulthin");
    expect(PAULTHIN_SOURCE.yards.kind).toBe("static");

    if (PAULTHIN_SOURCE.yards.kind === "static") {
      expect(PAULTHIN_SOURCE.yards.yards).toHaveLength(1);
      expect(PAULTHIN_SOURCE.yards.yards[0]).toMatchObject({
        code: "terrehaute",
        name: "Paul's Auto Yard - Terre Haute",
        operator: "Paul's Auto Yard",
        address: "2701 N 25th St",
        city: "Terre Haute",
        state: "IN",
        stateName: "Indiana",
        postalCode: "47804",
        phone: "812-232-9444",
        email: "salesterrehaute@rochesteriron.com",
        websiteUrl: "https://www.paulsautosalvage.com/terre-haute-location",
        initialMinimumCount: 332,
        service: { kind: "both" },
      });
    }

    const limits = await Effect.runPromise(
      EngineLimits.resolve(PAULTHIN_SOURCE.site.limits, PAULTHIN_SOURCE.site.sharedOriginGroup),
    );

    expect(limits.requestTimeoutMs).toBe(120_000);
    expect(limits.maxBodyBytes).toBe(50 * 1024 * 1024);

    const started = PAULTHIN_SOURCE.start();
    expect(started.pages).toHaveLength(1);
    expect(started.pages[0]).toMatchObject({
      key: "card::terrehaute",
      url: PAULTHIN_SEARCH_URL,
      method: "POST",
      body: "hdnChangeDisplay=card",
      followRedirects: false,
      streamBody: true,
      yardCode: "terrehaute",
    });
  });

  test("maps card fields, enforces ISO 3779 check-digit VINs, and decodes missing makes via vPIC", async () => {
    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: PAULTHIN_SOURCE,
        recording: makePaulthinRecording(340),
      }),
    );

    expect(res.requestsServed).toBe(2);
    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.vehicles).toHaveLength(339);
    expect(res.rejectedDetails).toHaveLength(1);
    expect(res.rejectedDetails[0]?.reason).toBe("invalid-vin");
    expect(res.rejectedDetails[0]?.context?.partialVin).toBe("1G2ZM187874160491");

    const byVin = new Map(res.vehicles.map((e) => [e.vehicle.vin, e.vehicle]));

    expect(byVin.get("5TDZA22C26S539670")).toEqual({
      source: "paulthin",
      vin: "5TDZA22C26S539670",
      year: 2006,
      make: "Toyota",
      model: "SIENNA",
      color: null,
      stockNumber: "R5210",
      imageUrl: "https://d1vnbry5hm94g5.cloudfront.net/7B/N6/C2/Q2/P-T.jpg",
      availableDate: null,
      locationCode: "terrehaute",
      locationName: "Paul's Auto Yard - Terre Haute",
      locationCity: "Terre Haute",
      state: "Indiana",
      stateAbbr: "IN",
      lat: 39.49946,
      lng: -87.379219,
      section: null,
      row: null,
      space: null,
      detailsUrl: "https://paulthin.hollanderstores.com/VehicleDealerShowParts/8568/73139385",
      partsUrl: "https://paulthin.hollanderstores.com/VehicleDealerShowParts/8568/73139385",
      pricesUrl: null,
      engine: null,
      trim: null,
      transmission: null,
    });

    expect(byVin.get("1C6RR7FG6DS613588")).toMatchObject({
      make: "Ram",
      model: "RAM1500",
      imageUrl: null,
    });
  });

  test("holds terrehaute as owner-or-config-changed on logo mismatch", async () => {
    const wrongLogoHtml = [
      "<!doctype html><html><body>",
      '<a href="/" class="hpdcLogo">Some Other Yard</a>',
      "<p>Showing 0 Vehicles in Inventory</p>",
      "</body></html>",
    ].join("\n");

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: PAULTHIN_SOURCE,
        recording: {
          source: "paulthin",
          day: DAY,
          runId: "paulthin-wrong-logo",
          pages: [makeCardPage(wrongLogoHtml, "paulthin-wrong-logo")],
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
