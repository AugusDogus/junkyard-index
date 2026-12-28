import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import type { CensusVehicle, IngestionDay, PriorRunSnapshot } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { VPIC_DECODE_BATCH_URL } from "../platforms/hollanderstores.ts";
import { replayRecordedRun, type RecordedPageEntry, type RecordedRun } from "../testing/replay.ts";
import { BEAVERS_SOURCE } from "./beavers.ts";

const DAY: IngestionDay = "2026-12-27";
const BEAVERS_SEARCH_URL = "https://beaversgarage.hollanderstores.com/VehicleDealerSearch";

function makeBeaversCards(count: number) {
  const cards: string[] = [
    [
      '<div class="individualPartHolder">',
      '  <div class="partImageHolder">',
      "    <div><span> &#39;14 HONDA ACCORD </span></div>",
      '    <div class="imageHolder"><img src="https://d1vnbry5hm94g5.cloudfront.net/QV/CK/HK/QK/R-T.jpg" /></div>',
      "    <ul><li>VIN 1HGCR2F54EA012026</li></ul>",
      "    <ul><li>Stock# 260627</li></ul>",
      '    <div class="linkHolder"><a href="/VehicleDealerShowParts/503/73130784">Parts</a></div>',
      "  </div>",
      "</div>",
    ].join("\n"),
    [
      '<div class="individualPartHolder">',
      '  <div class="partImageHolder">',
      "    <div><span> &#39;05 HONDA PILOT </span></div>",
      '    <div class="imageHolder"><img src="/Images/ImageNotAvailable_lessOld.png" /></div>',
      "    <ul><li>VIN 5FNRL3H71AB058373</li></ul>",
      "    <ul><li>Stock# 260625</li></ul>",
      '    <div class="linkHolder"><a href="/VehicleDealerShowParts/503/73123730">Parts</a></div>',
      "  </div>",
      "</div>",
    ].join("\n"),
    [
      '<div class="individualPartHolder">',
      '  <div class="partImageHolder">',
      "    <div><span> &#39;19  CIVIC </span></div>",
      '    <div class="imageHolder"><img src="https://d1vnbry5hm94g5.cloudfront.net/KF/CM/FZ/ZC/C-T.jpg" /></div>',
      "    <ul><li>VIN 19XFC2F69KE019875</li></ul>",
      "    <ul><li>Stock# 260426</li></ul>",
      '    <div class="linkHolder"><a href="/VehicleDealerShowParts/503/72515032">Parts</a></div>',
      "  </div>",
      "</div>",
    ].join("\n"),
    [
      '<div class="individualPartHolder">',
      '  <div class="partImageHolder">',
      "    <div><span> &#39;11  RAV 4 </span></div>",
      '    <div class="imageHolder"><img src="https://d1vnbry5hm94g5.cloudfront.net/Z6/PF/FP/C6/X-T.jpg" /></div>',
      "    <ul><li>VIN JTM2F4DV8B5042473</li></ul>",
      "    <ul><li>Stock# 260561</li></ul>",
      '    <div class="linkHolder"><a href="/VehicleDealerShowParts/503/72890001">Parts</a></div>',
      "  </div>",
      "</div>",
    ].join("\n"),
  ];

  // Fill remaining rows up to `count` so Beavers's minimum floor (92) is exercised cleanly.
  for (let i = cards.length; i < count; i += 1) {
    const seq = String(100000 + i);
    const vin = `1HGCM82633A${seq}`;

    cards.push(
      [
        '<div class="individualPartHolder">',
        '  <div class="partImageHolder">',
        "    <div><span> &#39;16 ACURA ILX </span></div>",
        '    <div class="imageHolder"><img src="https://d1vnbry5hm94g5.cloudfront.net/LE/I6/EP/EF/N-T.jpg" /></div>',
        `    <ul><li>VIN ${vin}</li></ul>`,
        `    <ul><li>Stock# 26${String(1000 + i)}</li></ul>`,
        `    <div class="linkHolder"><a href="/VehicleDealerShowParts/503/${72000000 + i}">Parts</a></div>`,
        "  </div>",
        "</div>",
      ].join("\n"),
    );
  }

  return {
    html: [
      "<!doctype html><html><body>",
      '<a href="/" class="hpdcLogo">BeaversCarSalvage</a>',
      `<p>Showing ${count} Vehicles in Inventory</p>`,
      cards.join("\n"),
      "</body></html>",
    ].join("\n"),
    vpicVins: ["19XFC2F69KE019875"],
  };
}

function makeBeaversRecording(count: number): RecordedRun {
  const { html, vpicVins } = makeBeaversCards(count);

  const pages: RecordedPageEntry[] = [
    {
      envelope: {
        version: 1,
        source: "beavers",
        day: DAY,
        runId: "beavers-unit-test",
        request: {
          method: "POST",
          url: BEAVERS_SEARCH_URL,
          requestBody: "hdnChangeDisplay=card",
        },
        response: {
          status: 200,
          finalUrl: BEAVERS_SEARCH_URL,
          headers: { "content-type": "text/html; charset=utf-8" },
        },
      },
      bodyText: html,
    },
    {
      envelope: {
        version: 1,
        source: "beavers",
        day: DAY,
        runId: "beavers-unit-test",
        request: {
          method: "POST",
          url: VPIC_DECODE_BATCH_URL,
          requestBody: new URLSearchParams({ format: "json", data: vpicVins.join(";") }).toString(),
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
  ];

  return {
    source: "beavers",
    day: DAY,
    runId: "beavers-unit-test",
    pages,
  };
}

describe("Beaver's Car Salvage source module (Hollander card view)", () => {
  test("declares exact yard metadata and single-read card-view start request", () => {
    expect(BEAVERS_SOURCE.source).toBe("beavers");
    expect(BEAVERS_SOURCE.yards.kind).toBe("static");

    if (BEAVERS_SOURCE.yards.kind === "static") {
      expect(BEAVERS_SOURCE.yards.yards).toHaveLength(1);
      expect(BEAVERS_SOURCE.yards.yards[0]).toMatchObject({
        code: "kannapolis",
        name: "Beaver's Car Salvage",
        city: "Kannapolis",
        state: "NC",
        stateName: "North Carolina",
        websiteUrl: "https://www.beaverscarsalvage.com/",
        initialMinimumCount: 92,
        service: { kind: "full_service" },
      });
    }

    const started = BEAVERS_SOURCE.start();
    expect(started.pages).toHaveLength(1);
    expect(started.pages[0]).toMatchObject({
      key: "card::kannapolis",
      url: BEAVERS_SEARCH_URL,
      method: "POST",
      body: "hdnChangeDisplay=card",
      streamBody: true,
      yardCode: "kannapolis",
    });
  });

  test("maps all Beaver's fields cleanly (full .jpg photo, /VehiclePartSearch/503 link, ImageNotAvailable -> null, vPIC blank-make decode, 3-way priors)", async () => {
    const baseRes = await Effect.runPromise(
      replayRecordedRun({
        definition: BEAVERS_SOURCE,
        recording: makeBeaversRecording(96),
      }),
    );

    expect(baseRes.requestsServed).toBe(2);
    expect(ChunkRunOutcome.$is("Complete")(baseRes.finalOutcome)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(baseRes.finalOutcome)) return;

    const vehicles = baseRes.vehicles.map((e) => e.vehicle);
    expect(vehicles).toHaveLength(95);
    expect(baseRes.rejectedDetails).toHaveLength(1);
    expect(baseRes.rejectedDetails[0]?.reason).toBe("missing-make");

    const byVin = new Map(vehicles.map((v) => [v.vin, v]));

    // 1. Standard native-make card: full-size .jpg + /VehiclePartSearch/503/<id>
    expect(byVin.get("1HGCR2F54EA012026")).toEqual({
      source: "beavers",
      vin: "1HGCR2F54EA012026",
      year: 2014,
      make: "Honda",
      model: "ACCORD",
      color: null,
      stockNumber: "260627",
      imageUrl: "https://d1vnbry5hm94g5.cloudfront.net/QV/CK/HK/QK/R.jpg",
      availableDate: null,
      locationCode: "kannapolis",
      locationName: "Beaver's Car Salvage",
      locationCity: "Kannapolis",
      state: "North Carolina",
      stateAbbr: "NC",
      lat: 35.5465596,
      lng: -80.7017609,
      section: null,
      row: null,
      space: null,
      detailsUrl: "https://beaversgarage.hollanderstores.com/VehiclePartSearch/503/73130784",
      partsUrl: "https://beaversgarage.hollanderstores.com/VehiclePartSearch/503/73130784",
      pricesUrl: null,
      engine: null,
      trim: null,
      transmission: null,
    });

    // 2. Native-make card with ImageNotAvailable + legacy non-check-digit VIN accepted
    const pilot = byVin.get("5FNRL3H71AB058373");
    expect(pilot?.make).toBe("Honda");
    expect(pilot?.imageUrl).toBeNull();

    // 3. Blank-make valid-VIN card decoded by vPIC + full-size .jpg
    const civic = byVin.get("19XFC2F69KE019875");
    expect(civic?.make).toBe("Honda");
    expect(civic?.model).toBe("CIVIC");
    expect(civic?.imageUrl).toBe("https://d1vnbry5hm94g5.cloudfront.net/KF/CM/FZ/ZC/C.jpg");

    // 4. Verify 3-way prior invariance (with prior, prior + synthetic departed)
    const firstVehicle = vehicles[0];

    if (firstVehicle === undefined) throw new Error("Expected at least one Beaver's vehicle.");

    const departedCar: CensusVehicle = {
      ...firstVehicle,
      vin: "1G1ZB5ST3LF199999",
      stockNumber: "999999",
    };

    const withPrior: PriorRunSnapshot = {
      priorCountsByYard: new Map([["kannapolis", vehicles.length]]),
      priorVehiclesByYard: new Map([["kannapolis", vehicles]]),
    };

    const withDeparted: PriorRunSnapshot = {
      priorCountsByYard: new Map([["kannapolis", vehicles.length + 1]]),
      priorVehiclesByYard: new Map([["kannapolis", [...vehicles, departedCar]]]),
    };

    for (const priorState of [withPrior, withDeparted]) {
      const res = await Effect.runPromise(
        replayRecordedRun({
          definition: BEAVERS_SOURCE,
          recording: makeBeaversRecording(96),
          priorState,
        }),
      );

      expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
      expect(res.vehicles).toHaveLength(95);
    }
  });

  test("holds kannapolis as below-minimum-floor when yard returns closed/empty page", async () => {
    const emptyHtml = [
      "<!doctype html><html><body>",
      '<a href="/" class="hpdcLogo">BeaversCarSalvage</a>',
      "<p>Showing 0 Vehicles in Inventory</p>",
      "</body></html>",
    ].join("\n");

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: BEAVERS_SOURCE,
        recording: {
          source: "beavers",
          day: DAY,
          runId: "beavers-empty",
          pages: [
            {
              envelope: {
                version: 1,
                source: "beavers",
                day: DAY,
                runId: "beavers-empty",
                request: {
                  method: "POST",
                  url: BEAVERS_SEARCH_URL,
                  requestBody: "hdnChangeDisplay=card",
                },
                response: {
                  status: 200,
                  finalUrl: BEAVERS_SEARCH_URL,
                  headers: { "content-type": "text/html; charset=utf-8" },
                },
              },
              bodyText: emptyHtml,
            },
          ],
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(res.finalOutcome)) {
      const outcome = res.finalOutcome.outcomes[0];
      expect(outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)).toBe(true);

      if (outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)) {
        expect(outcome.reason).toBe("below-minimum-floor");
      }
    }
  });

  test("preserves prior photo when card shows ImageNotAvailable without extra HTTP requests", async () => {
    const baseRecording = makeBeaversRecording(96);
    const firstPage = baseRecording.pages[0];

    if (firstPage === undefined) throw new Error("Expected card page in recording.");

    const extraNoPhotoCard = [
      '<div class="individualPartHolder">',
      '  <div class="partImageHolder">',
      "    <div><span> &#39;08 TOYOTA CAMRY </span></div>",
      '    <div class="imageHolder"><img src="/Images/ImageNotAvailable_lessOld.png" /></div>',
      "    <ul><li>VIN 4T1BE46K58U123456</li></ul>",
      "    <ul><li>Stock# 260699</li></ul>",
      '    <div class="linkHolder"><a href="/VehicleDealerShowParts/503/73199999">Parts</a></div>',
      "  </div>",
      "</div>",
    ].join("\n");

    const htmlWithTwoMissingPhotos = firstPage.bodyText
      .replace("Showing 96 Vehicles in Inventory", "Showing 97 Vehicles in Inventory")
      .replace("</body>", `${extraNoPhotoCard}\n</body>`);

    const recording: RecordedRun = {
      ...baseRecording,
      pages: [
        { ...firstPage, bodyText: htmlWithTwoMissingPhotos },
        ...baseRecording.pages.slice(1),
      ],
    };

    const coldRes = await Effect.runPromise(
      replayRecordedRun({ definition: BEAVERS_SOURCE, recording }),
    );

    expect(ChunkRunOutcome.$is("Complete")(coldRes.finalOutcome)).toBe(true);

    const priorVehicles = coldRes.vehicles.map((e) => {
      if (e.vehicle.vin === "5FNRL3H71AB058373") {
        return {
          ...e.vehicle,
          imageUrl: "https://d1vnbry5hm94g5.cloudfront.net/PR/IO/RP/HO/T.jpg",
        };
      }

      if (e.vehicle.vin === "1HGCR2F54EA012026") {
        return {
          ...e.vehicle,
          imageUrl: "https://d1vnbry5hm94g5.cloudfront.net/OL/DP/HO/TO/X.jpg",
        };
      }

      return e.vehicle;
    });

    const warmRes = await Effect.runPromise(
      replayRecordedRun({
        definition: BEAVERS_SOURCE,
        recording,
        priorState: {
          priorCountsByYard: new Map([["kannapolis", priorVehicles.length]]),
          priorVehiclesByYard: new Map([["kannapolis", priorVehicles]]),
        },
      }),
    );

    // Warm run reuses known blank-make VIN from priorRun -> only 1 card POST, 0 vPIC POSTs.
    expect(warmRes.requestsServed).toBe(1);
    expect(ChunkRunOutcome.$is("Complete")(warmRes.finalOutcome)).toBe(true);

    const byVin = new Map(warmRes.vehicles.map((e) => [e.vehicle.vin, e.vehicle]));
    expect(byVin.get("19XFC2F69KE019875")?.make).toBe("Honda");

    // (a) missing card photo + prior photo -> keeps prior photo
    expect(byVin.get("5FNRL3H71AB058373")?.imageUrl).toBe(
      "https://d1vnbry5hm94g5.cloudfront.net/PR/IO/RP/HO/T.jpg",
    );

    // (b) missing card photo + no prior photo -> null
    expect(byVin.get("4T1BE46K58U123456")?.imageUrl).toBeNull();

    // (c) real card photo -> uses new card photo instead of stale prior photo
    expect(byVin.get("1HGCR2F54EA012026")?.imageUrl).toBe(
      "https://d1vnbry5hm94g5.cloudfront.net/QV/CK/HK/QK/R.jpg",
    );
  });
});
