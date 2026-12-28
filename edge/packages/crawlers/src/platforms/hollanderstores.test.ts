import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import {
  documentedOverride,
  inventoryVinWithCheckDigit,
  type CensusVehicle,
  type IngestionDay,
  type PriorRunSnapshot,
  type TransportKind,
} from "../engine/public.ts";
import { EngineProgress, type EngineCursorEnvelope } from "../engine/progress.ts";
import { ChunkRunOutcome, runEngineChunk } from "../engine/runner.ts";
import {
  TransportFailure,
  createHttpTransportAdapter,
  type TransportAdapter,
  type TransportRegistry,
} from "../engine/transport.ts";
import {
  createInMemoryPartStore,
  replayRecordedRun,
  type RecordedPageEntry,
  type RecordedRun,
} from "../testing/replay.ts";
import {
  VPIC_DECODE_BATCH_URL,
  createHollanderStoresSource,
  hollanderDestinationUrl,
  hollanderPhoto,
  hollanderYear,
  type HollanderYardConfig,
} from "./hollanderstores.ts";

const DAY: IngestionDay = "2026-12-27";

const YARD_A: HollanderYardConfig = {
  code: "leblancsauto",
  tenant: "4573",
  name: "LeBlanc's Auto",
  logo: "LeBlanc's Auto",
  operator: "LeBlanc's Auto",
  address: "37 Willow Rd",
  city: "Bennington",
  state: "VT",
  postalCode: "05201",
  phone: "802-442-2308",
  email: null,
  lat: 42.914677329593,
  lng: -73.188332856971,
  websiteUrl: "https://leblancsauto.hollanderstores.com/",
  minimum: 1,
};

const YARD_B: HollanderYardConfig = {
  code: "vatchers",
  tenant: "4081",
  name: "Vatcher's Used Auto Parts",
  logo: "Vatchers Used Parts",
  operator: "Vatcher's Used Auto Parts",
  address: "225 Thorburn Rd",
  city: "St. John's",
  state: "NL",
  postalCode: "A1B 3M9",
  phone: "(709) 722-7476",
  email: null,
  lat: 47.5668652,
  lng: -52.7767641,
  websiteUrl: "https://vatchers.hollanderstores.com/",
  minimum: 1,
};

interface SyntheticCard {
  readonly headingHtml: string;
  readonly vin: string;
  readonly stock: string;
  readonly href: string;
  readonly imgSrc?: string | undefined;
}

function makeCardHtml(
  logo: string,
  total: number,
  cards: readonly SyntheticCard[],
  opts?: { readonly omitClosingHtml?: boolean; readonly extraBanner?: string },
): string {
  const cardMarkup = cards
    .map((c) => {
      const img = c.imgSrc ?? "/Images/ImageNotAvailable_lessOld.png";

      return [
        '<div class="individualPartHolder">',
        '  <div class="partImageHolder">',
        `    <div><span>${c.headingHtml}</span></div>`,
        `    <div class="imageHolder"><img src="${img}" alt="no image found" /></div>`,
        `    <ul><li>VIN ${c.vin}</li></ul>`,
        `    <ul><li>Stock# ${c.stock}</li></ul>`,
        `    <div class="linkHolder"><a href="${c.href}">View Parts</a></div>`,
        "  </div>",
        "</div>",
      ].join("\n");
    })
    .join("\n");

  return [
    "<!doctype html><html><body>",
    '<!-- <a class="hpdcLogo">Ignored Comment Logo</a> -->',
    `<a href="/" class="hpdcLogo">${logo}</a>`,
    `<p>Showing <b>${total}</b> Vehicles in Inventory</p>`,
    opts?.extraBanner ?? "",
    `<script>const ignored = '<div class="individualPartHolder"><span>&#39;20 FORD F150</span></div>';</script>`,
    cardMarkup,
    opts?.omitClosingHtml === true ? "</body>" : "</body></html>",
  ].join("\n");
}

function htmlPage(url: string, bodyText: string): RecordedPageEntry {
  return {
    envelope: {
      version: 1,
      source: "hollanderstores",
      day: DAY,
      runId: "hollander-unit-test",
      request: {
        method: "POST",
        url,
        requestBody: "hdnChangeDisplay=card",
      },
      response: {
        status: 200,
        finalUrl: url,
        headers: { "content-type": "text/html; charset=utf-8" },
      },
    },
    bodyText,
  };
}

function vpicPage(
  vins: readonly string[],
  results: readonly { readonly VIN: string; readonly Make: string | null }[],
): RecordedPageEntry {
  return {
    envelope: {
      version: 1,
      source: "hollanderstores",
      day: DAY,
      runId: "hollander-unit-test",
      request: {
        method: "POST",
        url: VPIC_DECODE_BATCH_URL,
        requestBody: new URLSearchParams({ format: "json", data: vins.join(";") }).toString(),
      },
      response: {
        status: 200,
        finalUrl: VPIC_DECODE_BATCH_URL,
        headers: { "content-type": "application/json; charset=utf-8" },
      },
    },
    bodyText: JSON.stringify({
      Count: results.length,
      Results: results.map((r) => ({ ...r, ErrorCode: "0" })),
    }),
  };
}

describe("Hollander Stores shared platform module", () => {
  test("hollanderYear, hollanderPhoto, and hollanderDestinationUrl enforce exact contracts", () => {
    expect(hollanderYear("'14", 2026)).toBe(2014);
    expect(hollanderYear("'27", 2026)).toBe(2027);
    expect(hollanderYear("'28", 2026)).toBe(1928);
    expect(hollanderYear("'28", 2026, 1985)).toBeNull();
    expect(hollanderYear("'85", 2026, 1985)).toBe(1985);
    expect(hollanderYear("'84", 2026, 1985)).toBeNull();
    expect(hollanderYear("2014", 2026)).toBeNull();

    const thumb = "https://d1vnbry5hm94g5.cloudfront.net/QV/CK/HK/QK/R-T.jpg";
    expect(hollanderPhoto(thumb, "card")).toBe(thumb);
    expect(hollanderPhoto(thumb, "full")).toBe(
      "https://d1vnbry5hm94g5.cloudfront.net/QV/CK/HK/QK/R.jpg",
    );
    expect(hollanderPhoto("/Images/ImageNotAvailable_lessOld.png", "card")).toBeNull();
    expect(hollanderPhoto("https://example.com/QV/CK/HK/QK/R-T.jpg", "card")).toBeNull();
    expect(hollanderPhoto(`${thumb}?sig=1`, "card")).toBeNull();

    const target = {
      tenant: "503",
      storeOrigin: "https://beaversgarage.hollanderstores.com",
      storeUrl: "https://beaversgarage.hollanderstores.com/",
      detailsUrlMode: "show-parts" as const,
    };

    expect(hollanderDestinationUrl("/VehicleDealerShowParts/503/73130784", target)).toBe(
      "https://beaversgarage.hollanderstores.com/VehicleDealerShowParts/503/73130784",
    );
    expect(
      hollanderDestinationUrl("/VehicleDealerShowParts/503/73130784", {
        ...target,
        detailsUrlMode: "part-search",
      }),
    ).toBe("https://beaversgarage.hollanderstores.com/VehiclePartSearch/503/73130784");
    expect(hollanderDestinationUrl("/VehicleDealerShowParts/999/73130784", target)).toBeNull();
    expect(
      hollanderDestinationUrl("https://evil.example/VehicleDealerShowParts/503/73130784", target),
    ).toBeNull();
  });

  test("single-read card view decodes blank makes via vPIC, strips ImageNotAvailable, maps WD2 Sprinter and Alfa Romeo, and quarantines intra-yard conflicting VINs", async () => {
    const source = createHollanderStoresSource({
      source: "hollanderstores",
      baseUrl: "https://leblancsauto.hollanderstores.com",
      yards: [YARD_A],
    });

    const extraGoodCards: SyntheticCard[] = [
      {
        headingHtml: " &#39;15 TOYOTA CAMRY ",
        vin: "4T1BF1FK7FU000001",
        stock: "S1008",
        href: "/VehicleDealerShowParts/4573/1008",
      },
      {
        headingHtml: " &#39;16 NISSAN ALTIMA ",
        vin: "1N4AL3AP3GC000002",
        stock: "S1009",
        href: "/VehicleDealerShowParts/4573/1009",
      },
      {
        headingHtml: " &#39;17 SUBARU OUTBACK ",
        vin: "4S4BSANC2H3000003",
        stock: "S1010",
        href: "/VehicleDealerShowParts/4573/1010",
      },
      {
        headingHtml: " &#39;18 MAZDA CX-5 ",
        vin: "JM3KFBCM3J0000004",
        stock: "S1011",
        href: "/VehicleDealerShowParts/4573/1011",
      },
    ];

    const html = makeCardHtml(YARD_A.logo, 11, [
      {
        headingHtml: " &#39;14 HONDA ACCORD ",
        vin: "1HGCR2F54EA012026",
        stock: "S1001",
        href: "/VehicleDealerShowParts/4573/1001",
        imgSrc: "https://d1vnbry5hm94g5.cloudfront.net/QV/CK/HK/QK/R-T.jpg",
      },
      {
        headingHtml: " &#39;19 ALFA-ROMEO GIULIA ",
        vin: "ZARFAMAN8K7600001",
        stock: "S1002",
        href: "/VehicleDealerShowParts/4573/1002",
        imgSrc: "/Images/ImageNotAvailable_lessOld.png",
      },
      {
        // Blank native make (double space after '19): decoded by vPIC -> Honda
        headingHtml: " &#39;19  CIVIC ",
        vin: "19XFC2F69KE019875",
        stock: "S1003",
        href: "/VehicleDealerShowParts/4573/1003",
      },
      {
        // Blank native make on WD2 Sprinter -> resolved to Freightliner
        headingHtml: " &#39;06  SPRINTER 2500 ",
        vin: "WD2PD644065934818",
        stock: "S1004",
        href: "/VehicleDealerShowParts/4573/1004",
      },
      {
        // Invalid ISO 3779 check digit -> rejected
        headingHtml: " &#39;10 HONDA ODYSSEY ",
        vin: "5FNRL3H71AB058373",
        stock: "S1005",
        href: "/VehicleDealerShowParts/4573/1005",
      },
      {
        // Conflicting VIN appearance 1
        headingHtml: " &#39;15 FORD ESCAPE ",
        vin: "1FMCU0G72FUA00001",
        stock: "S1006",
        href: "/VehicleDealerShowParts/4573/1006",
      },
      {
        // Conflicting VIN appearance 2 (different model/stock)
        headingHtml: " &#39;16 FORD FUSION ",
        vin: "1FMCU0G72FUA00001",
        stock: "S1007",
        href: "/VehicleDealerShowParts/4573/1007",
      },
      ...extraGoodCards,
    ]);

    const recording: RecordedRun = {
      source: "hollanderstores",
      day: DAY,
      runId: "hollander-unit-test",
      pages: [
        htmlPage("https://leblancsauto.hollanderstores.com/VehicleDealerSearch", html),
        vpicPage(
          ["19XFC2F69KE019875", "WD2PD644065934818"],
          [
            { VIN: "19XFC2F69KE019875", Make: "HONDA" },
            { VIN: "WD2PD644065934818", Make: "SPRINTER (DODGE OR FREIGHTLINER)" },
          ],
        ),
      ],
    };

    const result = await Effect.runPromise(replayRecordedRun({ definition: source, recording }));

    expect(result.requestsServed).toBe(2);
    expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(result.finalOutcome)) return;

    const byVin = new Map(result.vehicles.map((e) => [e.vehicle.vin, e.vehicle]));
    expect(byVin.size).toBe(8);

    const accord = byVin.get("1HGCR2F54EA012026");
    expect(accord?.year).toBe(2014);
    expect(accord?.make).toBe("Honda");
    expect(accord?.model).toBe("ACCORD");
    expect(accord?.imageUrl).toBe("https://d1vnbry5hm94g5.cloudfront.net/QV/CK/HK/QK/R-T.jpg");
    expect(accord?.detailsUrl).toBe(
      "https://leblancsauto.hollanderstores.com/VehicleDealerShowParts/4573/1001",
    );

    const alfa = byVin.get("ZARFAMAN8K7600001");
    expect(alfa?.make).toBe("Alfa Romeo");
    expect(alfa?.imageUrl).toBeNull();

    const civic = byVin.get("19XFC2F69KE019875");
    expect(civic?.make).toBe("Honda");
    expect(civic?.imageUrl).toBeNull();

    const sprinter = byVin.get("WD2PD644065934818");
    expect(sprinter?.make).toBe("Freightliner");
    expect(sprinter?.year).toBe(2006);

    // Invalid check digit (5FNRL3H71AB058373) and both conflicting VIN rows rejected
    expect(byVin.has("1FMCU0G72FUA00001")).toBe(false);
    expect(byVin.has("5FNRL3H71AB058373")).toBe(false);
  });

  test("handles closed/empty yards cleanly: accepted when minimum=0, held with below-minimum-floor when minimum>0", async () => {
    const closedZeroFloor = createHollanderStoresSource({
      source: "hollanderstores",
      baseUrl: "https://leblancsauto.hollanderstores.com",
      yards: [{ ...YARD_A, minimum: 0 }],
    });

    const emptyHtml = makeCardHtml(YARD_A.logo, 0, []);

    const acceptedRes = await Effect.runPromise(
      replayRecordedRun({
        definition: closedZeroFloor,
        recording: {
          source: "hollanderstores",
          day: DAY,
          runId: "hollander-empty-zero-floor",
          pages: [
            htmlPage("https://leblancsauto.hollanderstores.com/VehicleDealerSearch", emptyHtml),
          ],
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(acceptedRes.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(acceptedRes.finalOutcome)) {
      const outcome = acceptedRes.finalOutcome.outcomes[0];
      expect(outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)).toBe(true);
      expect(acceptedRes.vehicles).toHaveLength(0);
    }

    const twoYards = createHollanderStoresSource({
      source: "hollanderstores",
      baseUrl: "https://leblancsauto.hollanderstores.com",
      yards: [YARD_A, YARD_B],
    });

    const yardBHtml = makeCardHtml(YARD_B.logo, 1, [
      {
        headingHtml: " &#39;14 HONDA ACCORD ",
        vin: "1HGCR2F54EA012026",
        stock: "V1",
        href: "/VehicleDealerShowParts/4081/1",
      },
    ]);

    const heldRes = await Effect.runPromise(
      replayRecordedRun({
        definition: twoYards,
        recording: {
          source: "hollanderstores",
          day: DAY,
          runId: "hollander-empty-nonzero-floor",
          pages: [
            htmlPage("https://leblancsauto.hollanderstores.com/VehicleDealerSearch", emptyHtml),
            htmlPage("https://vatchers.hollanderstores.com/VehicleDealerSearch", yardBHtml),
          ],
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(heldRes.finalOutcome)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(heldRes.finalOutcome)) return;

    const byCode = new Map(
      heldRes.finalOutcome.outcomes.map((o) => [
        VerifiedYardOutcomes.$is("AcceptedYard")(o) ? o.yard.code : o.code,
        o,
      ]),
    );

    const aOut = byCode.get("leblancsauto");
    const bOut = byCode.get("vatchers");
    expect(aOut !== undefined && VerifiedYardOutcomes.$is("KeptYard")(aOut)).toBe(true);

    if (aOut !== undefined && VerifiedYardOutcomes.$is("KeptYard")(aOut)) {
      expect(aOut.reason).toBe("below-minimum-floor");
    }

    expect(bOut !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(bOut)).toBe(true);
  });

  test("isolates malformed HTML, count mismatch, foreign tenant link, and logo mismatch per yard", async () => {
    const cases: readonly {
      readonly label: string;
      readonly badHtml: string;
      readonly expectedReason: "unreadable-opening" | "owner-or-config-changed";
    }[] = [
      {
        label: "truncated before </html>",
        badHtml: makeCardHtml(
          YARD_A.logo,
          1,
          [
            {
              headingHtml: " &#39;14 HONDA ACCORD ",
              vin: "1HGCR2F54EA012026",
              stock: "S1",
              href: "/VehicleDealerShowParts/4573/1",
            },
          ],
          { omitClosingHtml: true },
        ),
        expectedReason: "unreadable-opening",
      },
      {
        label: "stated count mismatch (Showing 2 with 1 card)",
        badHtml: makeCardHtml(YARD_A.logo, 2, [
          {
            headingHtml: " &#39;14 HONDA ACCORD ",
            vin: "1HGCR2F54EA012026",
            stock: "S1",
            href: "/VehicleDealerShowParts/4573/1",
          },
        ]),
        expectedReason: "unreadable-opening",
      },
      {
        label: "foreign tenant URL",
        badHtml: makeCardHtml(YARD_A.logo, 1, [
          {
            headingHtml: " &#39;14 HONDA ACCORD ",
            vin: "1HGCR2F54EA012026",
            stock: "S1",
            href: "/VehicleDealerShowParts/9999/1",
          },
        ]),
        expectedReason: "unreadable-opening",
      },
      {
        label: "duplicate destination URL",
        badHtml: makeCardHtml(YARD_A.logo, 2, [
          {
            headingHtml: " &#39;14 HONDA ACCORD ",
            vin: "1HGCR2F54EA012026",
            stock: "S1",
            href: "/VehicleDealerShowParts/4573/1",
          },
          {
            headingHtml: " &#39;15 HONDA CIVIC ",
            vin: "19XFC2F69KE019875",
            stock: "S2",
            href: "/VehicleDealerShowParts/4573/1",
          },
        ]),
        expectedReason: "unreadable-opening",
      },
      {
        label: "logo mismatch",
        badHtml: makeCardHtml("Different Salvage Yard", 1, [
          {
            headingHtml: " &#39;14 HONDA ACCORD ",
            vin: "1HGCR2F54EA012026",
            stock: "S1",
            href: "/VehicleDealerShowParts/4573/1",
          },
        ]),
        expectedReason: "owner-or-config-changed",
      },
      {
        label: "ambiguous count banner",
        badHtml: makeCardHtml(
          YARD_A.logo,
          1,
          [
            {
              headingHtml: " &#39;14 HONDA ACCORD ",
              vin: "1HGCR2F54EA012026",
              stock: "S1",
              href: "/VehicleDealerShowParts/4573/1",
            },
          ],
          { extraBanner: "<p>Showing 99 Vehicles in Inventory</p>" },
        ),
        expectedReason: "unreadable-opening",
      },
    ];

    const source = createHollanderStoresSource({
      source: "hollanderstores",
      baseUrl: "https://leblancsauto.hollanderstores.com",
      yards: [YARD_A, YARD_B],
    });

    const goodB = makeCardHtml(YARD_B.logo, 1, [
      {
        headingHtml: " &#39;14 HONDA ACCORD ",
        vin: "1HGCR2F54EA012026",
        stock: "V1",
        href: "/VehicleDealerShowParts/4081/1",
      },
    ]);

    for (const testCase of cases) {
      const res = await Effect.runPromise(
        replayRecordedRun({
          definition: source,
          recording: {
            source: "hollanderstores",
            day: DAY,
            runId: `hollander-malformed-${testCase.label}`,
            pages: [
              htmlPage(
                "https://leblancsauto.hollanderstores.com/VehicleDealerSearch",
                testCase.badHtml,
              ),
              htmlPage("https://vatchers.hollanderstores.com/VehicleDealerSearch", goodB),
            ],
          },
        }),
      );

      expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome), testCase.label).toBe(true);

      if (!ChunkRunOutcome.$is("Complete")(res.finalOutcome)) continue;

      const byCode = new Map(
        res.finalOutcome.outcomes.map((o) => [
          VerifiedYardOutcomes.$is("AcceptedYard")(o) ? o.yard.code : o.code,
          o,
        ]),
      );

      const aOut = byCode.get("leblancsauto");
      const bOut = byCode.get("vatchers");
      expect(aOut !== undefined && VerifiedYardOutcomes.$is("KeptYard")(aOut), testCase.label).toBe(
        true,
      );

      if (aOut !== undefined && VerifiedYardOutcomes.$is("KeptYard")(aOut)) {
        expect(aOut.reason, testCase.label).toBe(testCase.expectedReason);
      }

      expect(
        bOut !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(bOut),
        testCase.label,
      ).toBe(true);
    }
  });

  test("cancels response stream and holds yard as transport-blocked when streamed body exceeds maxBodyBytes", async () => {
    const base = createHollanderStoresSource({
      source: "hollanderstores",
      baseUrl: "https://leblancsauto.hollanderstores.com",
      yards: [YARD_A, YARD_B],
    });

    const source = {
      ...base,
      site: {
        ...base.site,
        limits: {
          maxBodyBytes: documentedOverride(256 * 1024, "Test body cap for streaming enforcement."),
        },
      },
    };

    const goodB = makeCardHtml(YARD_B.logo, 1, [
      {
        headingHtml: " &#39;14 HONDA ACCORD ",
        vin: "1HGCR2F54EA012026",
        stock: "V1",
        href: "/VehicleDealerShowParts/4081/1",
      },
    ]);

    let cancelledOversize = false;

    const http = createHttpTransportAdapter(async (input) => {
      const url = input instanceof URL ? input.href : input;

      if (url.includes("leblancsauto")) {
        const oversizeStream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(300 * 1024));
          },
          cancel() {
            cancelledOversize = true;
          },
        });

        return new Response(oversizeStream, {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }

      return new Response(goodB, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    });

    const transports: TransportRegistry = {
      adapters: new Map<TransportKind, TransportAdapter>([["http", http]]),
    };

    const outcome = await Effect.runPromise(
      runEngineChunk({
        definition: source,
        day: DAY,
        runId: "hollander-stream-cap",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports,
        now: () => Date.parse(`${DAY}T06:00:00.000Z`),
        sleep: () => Effect.void,
      }),
    );

    expect(cancelledOversize).toBe(true);
    expect(ChunkRunOutcome.$is("Complete")(outcome)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(outcome)) return;

    const aOut = outcome.outcomes.find(
      (o) =>
        (VerifiedYardOutcomes.$is("AcceptedYard")(o) ? o.yard.code : o.code) === "leblancsauto",
    );

    expect(aOut !== undefined && VerifiedYardOutcomes.$is("KeptYard")(aOut)).toBe(true);

    if (aOut !== undefined && VerifiedYardOutcomes.$is("KeptYard")(aOut)) {
      expect(aOut.reason).toBe("transport-blocked");
    }
  });

  test("reuses known blank-make VINs from priorRun with zero vPIC POSTs and decodes only genuinely new unknown VINs", async () => {
    const source = createHollanderStoresSource({
      source: "hollanderstores",
      baseUrl: "https://leblancsauto.hollanderstores.com",
      yards: [YARD_A, YARD_B],
    });

    const makePriorCar = (yardCode: string, vin: string, make: string): CensusVehicle => ({
      source: "hollanderstores",
      vin,
      year: 2019,
      make,
      model: "CIVIC",
      color: null,
      stockNumber: "OLD1",
      imageUrl: null,
      availableDate: "2026-12-20",
      locationCode: yardCode,
      locationName: yardCode === YARD_A.code ? YARD_A.name : YARD_B.name,
      locationCity: yardCode === YARD_A.code ? YARD_A.city : YARD_B.city,
      state: yardCode === YARD_A.code ? "Vermont" : "Newfoundland and Labrador",
      stateAbbr: yardCode === YARD_A.code ? "VT" : "NL",
      lat: yardCode === YARD_A.code ? YARD_A.lat : YARD_B.lat,
      lng: yardCode === YARD_A.code ? YARD_A.lng : YARD_B.lng,
      section: null,
      row: null,
      space: null,
      detailsUrl: null,
      partsUrl: null,
      pricesUrl: null,
      engine: null,
      trim: null,
      transmission: null,
    });

    // Case 1: All blank-make VINs exist in priorRun (including cross-yard & legacy WD2 Sprinter string) -> ZERO vPIC POSTs.
    const yardAHtmlAllKnown = makeCardHtml(YARD_A.logo, 3, [
      {
        headingHtml: " &#39;19  CIVIC ",
        vin: "19XFC2F69KE019875",
        stock: "K1",
        href: "/VehicleDealerShowParts/4573/2001",
      },
      {
        headingHtml: " &#39;06  SPRINTER 2500 ",
        vin: "WD2PD644065934818",
        stock: "K2",
        href: "/VehicleDealerShowParts/4573/2002",
      },
      {
        headingHtml: " &#39;14 HONDA ACCORD ",
        vin: "1HGCR2F54EA012026",
        stock: "K3",
        href: "/VehicleDealerShowParts/4573/2003",
      },
    ]);

    const yardBHtml = makeCardHtml(YARD_B.logo, 1, [
      {
        headingHtml: " &#39;15 TOYOTA CAMRY ",
        vin: "4T1BF1FK7FU000001",
        stock: "B1",
        href: "/VehicleDealerShowParts/4081/3001",
      },
    ]);

    const priorAllKnown: PriorRunSnapshot = {
      priorCountsByYard: new Map([
        [YARD_A.code, 2],
        [YARD_B.code, 1],
      ]),
      priorVehiclesByYard: new Map([
        [
          YARD_A.code,
          [
            makePriorCar(YARD_A.code, "19XFC2F69KE019875", "Honda"),
            // Synthetic departed car must never be emitted
            makePriorCar(YARD_A.code, "1G1ZB5ST3LF199999", "Chevrolet"),
          ],
        ],
        [
          YARD_B.code,
          [makePriorCar(YARD_B.code, "WD2PD644065934818", "Sprinter (Dodge Or Freightliner)")],
        ],
      ]),
    };

    const seenUrlsAllKnown: string[] = [];

    const allKnownRes = await Effect.runPromise(
      replayRecordedRun({
        definition: source,
        priorState: priorAllKnown,
        recording: {
          source: "hollanderstores",
          day: DAY,
          runId: "hollander-prior-zero-vpic",
          pages: [
            htmlPage(
              "https://leblancsauto.hollanderstores.com/VehicleDealerSearch",
              yardAHtmlAllKnown,
            ),
            htmlPage("https://vatchers.hollanderstores.com/VehicleDealerSearch", yardBHtml),
          ],
        },
        wrapFetch: (base) => async (u, init) => {
          seenUrlsAllKnown.push(u instanceof URL ? u.href : u);

          return base(u, init);
        },
      }),
    );

    expect(allKnownRes.requestsServed).toBe(2);
    expect(seenUrlsAllKnown.filter((u) => u === VPIC_DECODE_BATCH_URL)).toHaveLength(0);
    expect(allKnownRes.cursorExceededSoftLimit).toBe(false);
    expect(ChunkRunOutcome.$is("Complete")(allKnownRes.finalOutcome)).toBe(true);

    const allKnownByVin = new Map(allKnownRes.vehicles.map((e) => [e.vehicle.vin, e.vehicle]));
    expect(allKnownByVin.get("19XFC2F69KE019875")?.make).toBe("Honda");
    expect(allKnownByVin.get("WD2PD644065934818")?.make).toBe("Freightliner");
    expect(allKnownByVin.has("1G1ZB5ST3LF199999")).toBe(false);

    // Case 2: Mix of known blank-make VIN + genuinely new unknown blank-make VIN -> only the unknown VIN hits vPIC.
    const yardAHtmlMixed = makeCardHtml(YARD_A.logo, 3, [
      {
        headingHtml: " &#39;19  CIVIC ",
        vin: "19XFC2F69KE019875",
        stock: "M1",
        href: "/VehicleDealerShowParts/4573/2101",
      },
      {
        headingHtml: " &#39;18  CX-5 ",
        vin: "JM3KFBCM3J0000004",
        stock: "M2",
        href: "/VehicleDealerShowParts/4573/2102",
      },
      {
        headingHtml: " &#39;14 HONDA ACCORD ",
        vin: "1HGCR2F54EA012026",
        stock: "M3",
        href: "/VehicleDealerShowParts/4573/2103",
      },
    ]);

    const vpicBodies: string[] = [];

    const mixedRes = await Effect.runPromise(
      replayRecordedRun({
        definition: source,
        priorState: priorAllKnown,
        recording: {
          source: "hollanderstores",
          day: DAY,
          runId: "hollander-prior-mixed-vpic",
          pages: [
            htmlPage(
              "https://leblancsauto.hollanderstores.com/VehicleDealerSearch",
              yardAHtmlMixed,
            ),
            vpicPage(["JM3KFBCM3J0000004"], [{ VIN: "JM3KFBCM3J0000004", Make: "MAZDA" }]),
            htmlPage("https://vatchers.hollanderstores.com/VehicleDealerSearch", yardBHtml),
          ],
        },
        wrapFetch: (base) => async (u, init) => {
          const url = u instanceof URL ? u.href : u;

          if (url === VPIC_DECODE_BATCH_URL) {
            vpicBodies.push(String(init?.body ?? ""));
          }

          return base(u, init);
        },
      }),
    );

    expect(mixedRes.requestsServed).toBe(3);
    expect(vpicBodies).toEqual(["format=json&data=JM3KFBCM3J0000004"]);
    expect(ChunkRunOutcome.$is("Complete")(mixedRes.finalOutcome)).toBe(true);

    const mixedByVin = new Map(mixedRes.vehicles.map((e) => [e.vehicle.vin, e.vehicle]));
    expect(mixedByVin.get("19XFC2F69KE019875")?.make).toBe("Honda");
    expect(mixedByVin.get("JM3KFBCM3J0000004")?.make).toBe("Mazda");
  });

  test("drains each yard's vPIC batches before fetching the next yard's card page so cursor state never accumulates across yards", async () => {
    const source = createHollanderStoresSource({
      source: "hollanderstores",
      baseUrl: "https://leblancsauto.hollanderstores.com",
      yards: [YARD_A, YARD_B],
    });

    const yardAHtml = makeCardHtml(YARD_A.logo, 1, [
      {
        headingHtml: " &#39;19  CIVIC ",
        vin: "19XFC2F69KE019875",
        stock: "A1",
        href: "/VehicleDealerShowParts/4573/4001",
      },
    ]);

    const yardBHtml = makeCardHtml(YARD_B.logo, 1, [
      {
        headingHtml: " &#39;18  CX-5 ",
        vin: "JM3KFBCM3J0000004",
        stock: "B1",
        href: "/VehicleDealerShowParts/4081/4002",
      },
    ]);

    const requestOrder: string[] = [];

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: source,
        recording: {
          source: "hollanderstores",
          day: DAY,
          runId: "hollander-drain-per-yard",
          pages: [
            htmlPage("https://leblancsauto.hollanderstores.com/VehicleDealerSearch", yardAHtml),
            vpicPage(["19XFC2F69KE019875"], [{ VIN: "19XFC2F69KE019875", Make: "HONDA" }]),
            htmlPage("https://vatchers.hollanderstores.com/VehicleDealerSearch", yardBHtml),
            vpicPage(["JM3KFBCM3J0000004"], [{ VIN: "JM3KFBCM3J0000004", Make: "MAZDA" }]),
          ],
        },
        wrapFetch: (base) => async (u, init) => {
          const url = u instanceof URL ? u.href : u;
          requestOrder.push(
            url === VPIC_DECODE_BATCH_URL ? `vpic:${String(init?.body ?? "")}` : url,
          );

          return base(u, init);
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.cursorExceededSoftLimit).toBe(false);
    expect(requestOrder).toEqual([
      "https://leblancsauto.hollanderstores.com/VehicleDealerSearch",
      "vpic:format=json&data=19XFC2F69KE019875",
      "https://vatchers.hollanderstores.com/VehicleDealerSearch",
      "vpic:format=json&data=JM3KFBCM3J0000004",
    ]);
  });

  test("retries mid-body ECONNRESET in streamBody mode, discards partial chunks, and accepts the yard on attempt 2", async () => {
    const source = createHollanderStoresSource({
      source: "hollanderstores",
      baseUrl: "https://leblancsauto.hollanderstores.com",
      yards: [YARD_A],
    });

    const partialAttempt1Html = [
      "<!doctype html><html><body>",
      `<a href="/" class="hpdcLogo">${YARD_A.logo}</a>`,
      "<p>Showing 2 Vehicles in Inventory</p>",
      '<div class="individualPartHolder">',
      '  <div class="partImageHolder">',
      "    <div><span> &#39;15 TOYOTA CAMRY </span></div>",
      "    <ul><li>VIN 4T1BF1FK7FU000001</li></ul>",
      "    <ul><li>Stock# PARTIAL1</li></ul>",
      '    <div class="linkHolder"><a href="/VehicleDealerShowParts/4573/9001">View Parts</a></div>',
      "  </div>",
      "</div>",
    ].join("\n");

    const fullAttempt2Html = makeCardHtml(YARD_A.logo, 1, [
      {
        headingHtml: " &#39;14 HONDA ACCORD ",
        vin: "1HGCR2F54EA012026",
        stock: "FINAL1",
        href: "/VehicleDealerShowParts/4573/9002",
      },
    ]);

    let postCount = 0;

    const http = createHttpTransportAdapter(async () => {
      postCount += 1;

      if (postCount === 1) {
        const encoder = new TextEncoder();
        let sentChunk = false;

        const flakyStream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!sentChunk) {
              sentChunk = true;
              controller.enqueue(encoder.encode(partialAttempt1Html));

              return;
            }

            controller.error(new Error("read ECONNRESET"));
          },
        });

        return new Response(flakyStream, {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }

      return new Response(fullAttempt2Html, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    });

    const partStore = createInMemoryPartStore();

    const outcome = await Effect.runPromise(
      runEngineChunk({
        definition: source,
        day: DAY,
        runId: "hollander-stream-econnreset-retry",
        cursor: null,
        partStore,
        transports: { adapters: new Map<TransportKind, TransportAdapter>([["http", http]]) },
        now: () => Date.parse(`${DAY}T06:00:00.000Z`),
        sleep: () => Effect.void,
      }),
    );

    expect(postCount).toBe(2);
    expect(ChunkRunOutcome.$is("Complete")(outcome)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(outcome)) return;

    const yardOutcome = outcome.outcomes[0];
    expect(yardOutcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(yardOutcome)).toBe(
      true,
    );

    const published = (
      await Effect.runPromise(
        Effect.forEach(outcome.vehicleParts, (ref) =>
          EngineProgress.readVehiclePart(partStore, ref),
        ),
      )
    ).flat();

    expect(published.map((e) => e.vehicle.vin)).toEqual(["1HGCR2F54EA012026"]);
  });

  test("retries a single vPIC HTTP 500 and publishes all native and vPIC-decoded cars", async () => {
    const source = createHollanderStoresSource({
      source: "hollanderstores",
      baseUrl: "https://leblancsauto.hollanderstores.com",
      yards: [YARD_A],
    });

    const html = makeCardHtml(YARD_A.logo, 2, [
      {
        headingHtml: " &#39;14 HONDA ACCORD ",
        vin: "1HGCR2F54EA012026",
        stock: "S1",
        href: "/VehicleDealerShowParts/4573/5001",
      },
      {
        headingHtml: " &#39;19  CIVIC ",
        vin: "19XFC2F69KE019875",
        stock: "S2",
        href: "/VehicleDealerShowParts/4573/5002",
      },
    ]);

    let vpicAttempts = 0;

    const http = createHttpTransportAdapter(async (input) => {
      const url = input instanceof URL ? input.href : input;

      if (url === VPIC_DECODE_BATCH_URL) {
        vpicAttempts += 1;

        if (vpicAttempts === 1) {
          return new Response("Internal Server Error", {
            status: 500,
            headers: { "content-type": "text/plain" },
          });
        }

        return new Response(
          JSON.stringify({
            Count: 1,
            Results: [{ VIN: "19XFC2F69KE019875", Make: "HONDA", ErrorCode: "0" }],
          }),
          { status: 200, headers: { "content-type": "application/json; charset=utf-8" } },
        );
      }

      return new Response(html, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    });

    const partStore = createInMemoryPartStore();

    const outcome = await Effect.runPromise(
      runEngineChunk({
        definition: source,
        day: DAY,
        runId: "hollander-vpic-single-500",
        cursor: null,
        partStore,
        transports: { adapters: new Map<TransportKind, TransportAdapter>([["http", http]]) },
        now: () => Date.parse(`${DAY}T06:00:00.000Z`),
        sleep: () => Effect.void,
      }),
    );

    expect(vpicAttempts).toBe(2);
    expect(ChunkRunOutcome.$is("Complete")(outcome)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(outcome)) return;

    const yardOutcome = outcome.outcomes[0];
    expect(yardOutcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(yardOutcome)).toBe(
      true,
    );

    const published = (
      await Effect.runPromise(
        Effect.forEach(outcome.vehicleParts, (ref) =>
          EngineProgress.readVehiclePart(partStore, ref),
        ),
      )
    ).flat();

    expect(published.map((e) => `${e.vehicle.vin}:${e.vehicle.make}`).sort()).toEqual([
      "19XFC2F69KE019875:Honda",
      "1HGCR2F54EA012026:Honda",
    ]);
  });

  test("degrades cleanly on exhausted vPIC 500/503 retries: rejects only undecoded blank-make cards while still holding large outages", async () => {
    const source = createHollanderStoresSource({
      source: "hollanderstores",
      baseUrl: "https://leblancsauto.hollanderstores.com",
      yards: [YARD_A],
    });

    const smallBlankMakeHtml = makeCardHtml(YARD_A.logo, 4, [
      {
        headingHtml: " &#39;14 HONDA ACCORD ",
        vin: "1HGCR2F54EA012026",
        stock: "N1",
        href: "/VehicleDealerShowParts/4573/5101",
      },
      {
        headingHtml: " &#39;15 TOYOTA CAMRY ",
        vin: "4T1BF1FK7FU000001",
        stock: "N2",
        href: "/VehicleDealerShowParts/4573/5102",
      },
      {
        headingHtml: " &#39;16 NISSAN ALTIMA ",
        vin: "1N4AL3AP3GC000002",
        stock: "N3",
        href: "/VehicleDealerShowParts/4573/5103",
      },
      {
        headingHtml: " &#39;19  CIVIC ",
        vin: "19XFC2F69KE019875",
        stock: "B1",
        href: "/VehicleDealerShowParts/4573/5104",
      },
    ]);

    for (const status of [500, 503] as const) {
      let vpicAttempts = 0;

      const http = createHttpTransportAdapter(async (input) => {
        const url = input instanceof URL ? input.href : input;

        if (url === VPIC_DECODE_BATCH_URL) {
          vpicAttempts += 1;

          return new Response("upstream failure", {
            status,
            headers: { "content-type": "text/plain" },
          });
        }

        return new Response(smallBlankMakeHtml, {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      });

      const partStore = createInMemoryPartStore();

      const outcome = await Effect.runPromise(
        runEngineChunk({
          definition: source,
          day: DAY,
          runId: `hollander-vpic-exhausted-${status}`,
          cursor: null,
          partStore,
          transports: { adapters: new Map<TransportKind, TransportAdapter>([["http", http]]) },
          now: () => Date.parse(`${DAY}T06:00:00.000Z`),
          sleep: () => Effect.void,
        }),
      );

      // 1 initial POST + 2 retries = 3 total attempts before degrading
      expect(vpicAttempts, `status ${status}`).toBe(3);
      expect(ChunkRunOutcome.$is("Complete")(outcome), `status ${status}`).toBe(true);

      if (!ChunkRunOutcome.$is("Complete")(outcome)) continue;

      const yardOutcome = outcome.outcomes[0];
      expect(
        yardOutcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(yardOutcome),
        `status ${status}`,
      ).toBe(true);

      const published = (
        await Effect.runPromise(
          Effect.forEach(outcome.vehicleParts, (ref) =>
            EngineProgress.readVehiclePart(partStore, ref),
          ),
        )
      ).flat();

      expect(published.map((e) => e.vehicle.vin).sort(), `status ${status}`).toEqual([
        "1HGCR2F54EA012026",
        "1N4AL3AP3GC000002",
        "4T1BF1FK7FU000001",
      ]);
      expect(outcome.diagnostics.rejectedDetails).toHaveLength(1);
      expect(outcome.diagnostics.rejectedDetails[0]?.reason).toBe("missing-make");
      expect(outcome.diagnostics.rejectedDetails[0]?.vin).toBe("19XFC2F69KE019875");
    }

    // Large vPIC outage (>30% of yard undecoded) still holds the yard safely.
    const largeBlankMakeHtml = makeCardHtml(YARD_A.logo, 2, [
      {
        headingHtml: " &#39;14 HONDA ACCORD ",
        vin: "1HGCR2F54EA012026",
        stock: "N1",
        href: "/VehicleDealerShowParts/4573/5201",
      },
      {
        headingHtml: " &#39;19  CIVIC ",
        vin: "19XFC2F69KE019875",
        stock: "B1",
        href: "/VehicleDealerShowParts/4573/5202",
      },
    ]);

    const largeOutageHttp = createHttpTransportAdapter(async (input) => {
      const url = input instanceof URL ? input.href : input;

      if (url === VPIC_DECODE_BATCH_URL) {
        return new Response("Service Unavailable", {
          status: 503,
          headers: { "content-type": "text/plain" },
        });
      }

      return new Response(largeBlankMakeHtml, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    });

    const largeOutcome = await Effect.runPromise(
      runEngineChunk({
        definition: source,
        day: DAY,
        runId: "hollander-vpic-large-outage",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: {
          adapters: new Map<TransportKind, TransportAdapter>([["http", largeOutageHttp]]),
        },
        now: () => Date.parse(`${DAY}T06:00:00.000Z`),
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(largeOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(largeOutcome)) {
      const yardOutcome = largeOutcome.outcomes[0];
      expect(yardOutcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(yardOutcome)).toBe(
        true,
      );

      if (yardOutcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(yardOutcome)) {
        expect(yardOutcome.reason).toBe("unreadable-slice-cap-exceeded");
      }
    }
  });

  test("defers chunk on vPIC HTTP 429 with long Retry-After without dropping blank-make cards and completes on resume", async () => {
    const source = createHollanderStoresSource({
      source: "hollanderstores",
      baseUrl: "https://leblancsauto.hollanderstores.com",
      yards: [YARD_A],
    });

    const html = makeCardHtml(YARD_A.logo, 2, [
      {
        headingHtml: " &#39;14 HONDA ACCORD ",
        vin: "1HGCR2F54EA012026",
        stock: "R1",
        href: "/VehicleDealerShowParts/4573/5301",
      },
      {
        headingHtml: " &#39;19  CIVIC ",
        vin: "19XFC2F69KE019875",
        stock: "R2",
        href: "/VehicleDealerShowParts/4573/5302",
      },
    ]);

    let vpicAttempts = 0;

    const http = createHttpTransportAdapter(async (input) => {
      const url = input instanceof URL ? input.href : input;

      if (url === VPIC_DECODE_BATCH_URL) {
        vpicAttempts += 1;

        if (vpicAttempts === 1) {
          return new Response("Too Many Requests", {
            status: 429,
            headers: { "retry-after": "120", "content-type": "text/plain" },
          });
        }

        return new Response(
          JSON.stringify({
            Count: 1,
            Results: [{ VIN: "19XFC2F69KE019875", Make: "HONDA", ErrorCode: "0" }],
          }),
          { status: 200, headers: { "content-type": "application/json; charset=utf-8" } },
        );
      }

      return new Response(html, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    });

    const partStore = createInMemoryPartStore();

    const transports: TransportRegistry = {
      adapters: new Map<TransportKind, TransportAdapter>([["http", http]]),
    };

    const chunk1 = await Effect.runPromise(
      runEngineChunk({
        definition: source,
        day: DAY,
        runId: "hollander-vpic-429-defer",
        cursor: null,
        partStore,
        transports,
        now: () => Date.parse(`${DAY}T06:00:00.000Z`),
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("Defer")(chunk1)).toBe(true);

    if (!ChunkRunOutcome.$is("Defer")(chunk1)) return;

    expect(chunk1.deferMs).toBe(120_000);

    const chunk2 = await Effect.runPromise(
      runEngineChunk({
        definition: source,
        day: DAY,
        runId: "hollander-vpic-429-defer",
        cursor: chunk1.cursor,
        partStore,
        transports,
        now: () => Date.parse(`${DAY}T06:03:00.000Z`),
        sleep: () => Effect.void,
      }),
    );

    expect(vpicAttempts).toBe(2);
    expect(ChunkRunOutcome.$is("Complete")(chunk2)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(chunk2)) return;

    const published = (
      await Effect.runPromise(
        Effect.forEach(chunk2.vehicleParts, (ref) =>
          EngineProgress.readVehiclePart(partStore, ref),
        ),
      )
    ).flat();

    expect(published.map((e) => `${e.vehicle.vin}:${e.vehicle.make}`).sort()).toEqual([
      "19XFC2F69KE019875:Honda",
      "1HGCR2F54EA012026:Honda",
    ]);
  });

  test("degrades cleanly on malformed vPIC HTTP 200 payloads by rejecting only undecoded blank-make cards", async () => {
    const source = createHollanderStoresSource({
      source: "hollanderstores",
      baseUrl: "https://leblancsauto.hollanderstores.com",
      yards: [YARD_A],
    });

    const html = makeCardHtml(YARD_A.logo, 4, [
      {
        headingHtml: " &#39;14 HONDA ACCORD ",
        vin: "1HGCR2F54EA012026",
        stock: "M1",
        href: "/VehicleDealerShowParts/4573/5401",
      },
      {
        headingHtml: " &#39;15 TOYOTA CAMRY ",
        vin: "4T1BF1FK7FU000001",
        stock: "M2",
        href: "/VehicleDealerShowParts/4573/5402",
      },
      {
        headingHtml: " &#39;16 NISSAN ALTIMA ",
        vin: "1N4AL3AP3GC000002",
        stock: "M3",
        href: "/VehicleDealerShowParts/4573/5403",
      },
      {
        headingHtml: " &#39;19  CIVIC ",
        vin: "19XFC2F69KE019875",
        stock: "M4",
        href: "/VehicleDealerShowParts/4573/5404",
      },
    ]);

    const malformedPayloads = [
      { label: "invalid JSON", body: "<html>maintenance</html>" },
      {
        label: "foreign VIN mismatch",
        body: JSON.stringify({
          Count: 1,
          Results: [{ VIN: "JM3KFBCM3J0000004", Make: "MAZDA", ErrorCode: "0" }],
        }),
      },
    ] as const;

    for (const payload of malformedPayloads) {
      const res = await Effect.runPromise(
        replayRecordedRun({
          definition: source,
          recording: {
            source: "hollanderstores",
            day: DAY,
            runId: `hollander-vpic-malformed-${payload.label}`,
            pages: [
              htmlPage("https://leblancsauto.hollanderstores.com/VehicleDealerSearch", html),
              {
                envelope: {
                  version: 1,
                  source: "hollanderstores",
                  day: DAY,
                  runId: `hollander-vpic-malformed-${payload.label}`,
                  request: {
                    method: "POST",
                    url: VPIC_DECODE_BATCH_URL,
                    requestBody: "format=json&data=19XFC2F69KE019875",
                  },
                  response: {
                    status: 200,
                    finalUrl: VPIC_DECODE_BATCH_URL,
                    headers: { "content-type": "application/json; charset=utf-8" },
                  },
                },
                bodyText: payload.body,
              },
            ],
          },
        }),
      );

      expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome), payload.label).toBe(true);

      if (!ChunkRunOutcome.$is("Complete")(res.finalOutcome)) continue;

      const yardOutcome = res.finalOutcome.outcomes[0];
      expect(
        yardOutcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(yardOutcome),
        payload.label,
      ).toBe(true);
      expect(res.vehicles.map((e) => e.vehicle.vin).sort(), payload.label).toEqual([
        "1HGCR2F54EA012026",
        "1N4AL3AP3GC000002",
        "4T1BF1FK7FU000001",
      ]);
      expect(res.rejectedDetails, payload.label).toHaveLength(1);
      expect(res.rejectedDetails[0]?.reason, payload.label).toBe("missing-make");
      expect(res.rejectedDetails[0]?.vin, payload.label).toBe("19XFC2F69KE019875");
    }
  });

  test("skips remaining queued vPIC batches and cleans stale state when a yard is held between two vPIC batches", async () => {
    const source = createHollanderStoresSource({
      source: "hollanderstores",
      baseUrl: "https://leblancsauto.hollanderstores.com",
      yards: [YARD_A, YARD_B],
    });

    const validVin = (prefix8: string, suffix8: string): string => {
      for (const check of "0123456789X") {
        const candidate = `${prefix8}${check}${suffix8}`;

        if (inventoryVinWithCheckDigit(candidate, "") === candidate) return candidate;
      }

      throw new Error(`No valid ISO 3779 check digit for ${prefix8}_${suffix8}.`);
    };

    // 52 blank-make VINs -> 2 vPIC batches (batch 0: 50 VINs, batch 1: 2 VINs).
    const yardACards: SyntheticCard[] = [
      {
        headingHtml: " &#39;14 HONDA ACCORD ",
        vin: "1HGCR2F54EA012026",
        stock: "NATIVE1",
        href: "/VehicleDealerShowParts/4573/6000",
      },
    ];

    for (let i = 0; i < 52; i += 1) {
      const seq = String(i + 1).padStart(3, "0");

      yardACards.push({
        headingHtml: " &#39;19  CIVIC ",
        vin: validVin("19XFC2F6", `KE600${seq}`),
        stock: `BLANK-${seq}`,
        href: `/VehicleDealerShowParts/4573/${6100 + i}`,
      });
    }

    const yardAHtml = makeCardHtml(YARD_A.logo, yardACards.length, yardACards);

    const yardBHtml = makeCardHtml(YARD_B.logo, 1, [
      {
        headingHtml: " &#39;18 ACURA MDX ",
        vin: "5J8YD3H36JL001078",
        stock: "VB1",
        href: "/VehicleDealerShowParts/4081/7001",
      },
    ]);

    let clockMs = Date.parse(`${DAY}T06:00:00.000Z`);
    const vpicRequestBodies: string[] = [];

    const http = createHttpTransportAdapter(async (input, init) => {
      const url = input instanceof URL ? input.href : input;

      if (url === VPIC_DECODE_BATCH_URL) {
        vpicRequestBodies.push(String(init?.body ?? ""));
        // Advance clock past the 180s chunk work budget so batch 0 pauses on wall budget
        // across maxAttemptsPerPage (3) chunks and holds Yard A before batch 1 ever runs.
        clockMs += 200_000;

        return new Response("Service Unavailable", {
          status: 503,
          headers: { "content-type": "text/plain" },
        });
      }

      if (url.includes("leblancsauto")) {
        return new Response(yardAHtml, {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }

      return new Response(yardBHtml, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    });

    const partStore = createInMemoryPartStore();

    const transports: TransportRegistry = {
      adapters: new Map<TransportKind, TransportAdapter>([["http", http]]),
    };

    let cursor: EngineCursorEnvelope | null = null;
    let finalOutcome: ChunkRunOutcome | null = null;

    for (let step = 0; step < 6; step += 1) {
      const out: ChunkRunOutcome = await Effect.runPromise(
        runEngineChunk({
          definition: source,
          day: DAY,
          runId: "hollander-held-between-vpic-batches",
          cursor,
          partStore,
          transports,
          now: () => clockMs,
          sleep: () => Effect.void,
        }),
      );

      if (ChunkRunOutcome.$is("Continue")(out)) {
        cursor = out.cursor;
        continue;
      }

      finalOutcome = out;
      break;
    }

    // Batch 0 attempted 3 times (maxAttemptsPerPage), then held Yard A; batch 1 was skipped (0 requests).
    expect(vpicRequestBodies).toHaveLength(3);
    expect(new Set(vpicRequestBodies).size).toBe(1);
    expect(finalOutcome !== null && ChunkRunOutcome.$is("Complete")(finalOutcome)).toBe(true);

    if (finalOutcome === null || !ChunkRunOutcome.$is("Complete")(finalOutcome)) return;

    const byCode = new Map(
      finalOutcome.outcomes.map((o) => [
        VerifiedYardOutcomes.$is("AcceptedYard")(o) ? o.yard.code : o.code,
        o,
      ]),
    );

    const aOut = byCode.get(YARD_A.code);
    const bOut = byCode.get(YARD_B.code);

    expect(aOut !== undefined && VerifiedYardOutcomes.$is("KeptYard")(aOut)).toBe(true);

    if (aOut !== undefined && VerifiedYardOutcomes.$is("KeptYard")(aOut)) {
      expect(aOut.reason).toBe("transport-blocked");
    }

    expect(bOut !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(bOut)).toBe(true);

    const published = (
      await Effect.runPromise(
        Effect.forEach(finalOutcome.vehicleParts, (ref) =>
          EngineProgress.readVehiclePart(partStore, ref),
        ),
      )
    ).flat();

    // Yard A's native-make cars are NOT published when Yard A is held; Yard B publishes cleanly.
    expect(published.map((e) => `${e.vehicle.locationCode}:${e.vehicle.vin}`)).toEqual([
      "vatchers:5J8YD3H36JL001078",
    ]);

    const unpackedCursor = await Effect.runPromise(
      EngineProgress.unpackCursor(finalOutcome.cursor, partStore, {
        source: "hollanderstores",
        runId: "hollander-held-between-vpic-batches",
      }),
    );

    expect(unpackedCursor.sourceState).toEqual({ vpicBatches: {} });
  });

  test("publishes null when a Hollander card loses its photo while preserving prior photo only when preservePriorPhoto is enabled", async () => {
    const htmlWithoutPhoto = makeCardHtml(YARD_A.logo, 1, [
      {
        headingHtml: " &#39;14 HONDA ACCORD ",
        vin: "1HGCR2F54EA012026",
        stock: "P1",
        href: "/VehicleDealerShowParts/4573/8001",
        imgSrc: "/Images/ImageNotAvailable_lessOld.png",
      },
    ]);

    const priorPhoto = "https://d1vnbry5hm94g5.cloudfront.net/QV/CK/HK/QK/R-T.jpg";

    const priorVehicle: CensusVehicle = {
      source: "hollanderstores",
      vin: "1HGCR2F54EA012026",
      year: 2014,
      make: "Honda",
      model: "ACCORD",
      color: null,
      stockNumber: "P1",
      imageUrl: priorPhoto,
      availableDate: "2026-12-20",
      locationCode: YARD_A.code,
      locationName: YARD_A.name,
      locationCity: YARD_A.city,
      state: "Vermont",
      stateAbbr: "VT",
      lat: YARD_A.lat,
      lng: YARD_A.lng,
      section: null,
      row: null,
      space: null,
      detailsUrl: "https://leblancsauto.hollanderstores.com/VehicleDealerShowParts/4573/8001",
      partsUrl: "https://leblancsauto.hollanderstores.com/VehicleDealerShowParts/4573/8001",
      pricesUrl: null,
      engine: null,
      trim: null,
      transmission: null,
    };

    const priorState: PriorRunSnapshot = {
      priorCountsByYard: new Map([[YARD_A.code, 1]]),
      priorVehiclesByYard: new Map([[YARD_A.code, [priorVehicle]]]),
    };

    const recording: RecordedRun = {
      source: "hollanderstores",
      day: DAY,
      runId: "hollander-photo-removal",
      pages: [
        htmlPage("https://leblancsauto.hollanderstores.com/VehicleDealerSearch", htmlWithoutPhoto),
      ],
    };

    const hollanderDefault = createHollanderStoresSource({
      source: "hollanderstores",
      baseUrl: "https://leblancsauto.hollanderstores.com",
      yards: [YARD_A],
    });

    const hollanderRes = await Effect.runPromise(
      replayRecordedRun({ definition: hollanderDefault, recording, priorState }),
    );

    expect(ChunkRunOutcome.$is("Complete")(hollanderRes.finalOutcome)).toBe(true);
    expect(hollanderRes.vehicles[0]?.vehicle.imageUrl).toBeNull();

    const optInPreserve = createHollanderStoresSource({
      source: "hollanderstores",
      baseUrl: "https://leblancsauto.hollanderstores.com",
      preservePriorPhoto: true,
      yards: [YARD_A],
    });

    const preserveRes = await Effect.runPromise(
      replayRecordedRun({ definition: optInPreserve, recording, priorState }),
    );

    expect(ChunkRunOutcome.$is("Complete")(preserveRes.finalOutcome)).toBe(true);
    expect(preserveRes.vehicles[0]?.vehicle.imageUrl).toBe(priorPhoto);
  });

  test("gives vPIC POSTs a 20s per-request timeout so a hung vPIC batch degrades via onPageFailure instead of burning the 180s chunk budget", async () => {
    const source = createHollanderStoresSource({
      source: "hollanderstores",
      baseUrl: "https://leblancsauto.hollanderstores.com",
      yards: [YARD_A],
    });

    const html = makeCardHtml(YARD_A.logo, 4, [
      {
        headingHtml: " &#39;14 HONDA ACCORD ",
        vin: "1HGCR2F54EA012026",
        stock: "T1",
        href: "/VehicleDealerShowParts/4573/9001",
      },
      {
        headingHtml: " &#39;15 TOYOTA CAMRY ",
        vin: "4T1BF1FK7FU000001",
        stock: "T2",
        href: "/VehicleDealerShowParts/4573/9002",
      },
      {
        headingHtml: " &#39;16 NISSAN ALTIMA ",
        vin: "1N4AL3AP3GC000002",
        stock: "T3",
        href: "/VehicleDealerShowParts/4573/9003",
      },
      {
        headingHtml: " &#39;19  CIVIC ",
        vin: "19XFC2F69KE019875",
        stock: "T4",
        href: "/VehicleDealerShowParts/4573/9004",
      },
    ]);

    let clockMs = Date.parse(`${DAY}T06:00:00.000Z`);
    const cardTimeouts: number[] = [];
    const vpicTimeouts: number[] = [];

    const baseHttp = createHttpTransportAdapter(
      async () =>
        new Response(html, {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
    );

    const adapter: TransportAdapter = {
      kind: "http",
      name: "vpic-timeout-capture",
      send: (req) => {
        if (req.url === VPIC_DECODE_BATCH_URL) {
          vpicTimeouts.push(req.timeoutMs);
          clockMs += req.timeoutMs;

          return Effect.fail(
            TransportFailure.Timeout({
              url: req.url,
              detail: `Timed out after ${req.timeoutMs} ms.`,
            }),
          );
        }

        cardTimeouts.push(req.timeoutMs);

        return baseHttp.send(req);
      },
    };

    const partStore = createInMemoryPartStore();

    const outcome = await Effect.runPromise(
      runEngineChunk({
        definition: source,
        day: DAY,
        runId: "hollander-vpic-short-timeout",
        cursor: null,
        partStore,
        transports: { adapters: new Map<TransportKind, TransportAdapter>([["http", adapter]]) },
        now: () => clockMs,
        sleep: (ms) => Effect.sync(() => void (clockMs += ms)),
      }),
    );

    expect(cardTimeouts).toEqual([120_000]);
    expect(vpicTimeouts).toEqual([20_000, 20_000, 20_000]);
    expect(ChunkRunOutcome.$is("Complete")(outcome)).toBe(true);

    if (!ChunkRunOutcome.$is("Complete")(outcome)) return;

    const yardOut = outcome.outcomes[0];
    expect(yardOut !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(yardOut)).toBe(true);

    const published = (
      await Effect.runPromise(
        Effect.forEach(outcome.vehicleParts, (ref) =>
          EngineProgress.readVehiclePart(partStore, ref),
        ),
      )
    ).flat();

    expect(published.map((e) => e.vehicle.vin).sort()).toEqual([
      "1HGCR2F54EA012026",
      "1N4AL3AP3GC000002",
      "4T1BF1FK7FU000001",
    ]);
    expect(outcome.diagnostics.rejectedDetails).toHaveLength(1);
    expect(outcome.diagnostics.rejectedDetails[0]?.reason).toBe("missing-make");
  });

  test("caps persistent vPIC HTTP 429 deferrals and degrades to missing-make so later yards in the same run complete", async () => {
    const source = createHollanderStoresSource({
      source: "hollanderstores",
      baseUrl: "https://leblancsauto.hollanderstores.com",
      yards: [YARD_A, YARD_B],
    });

    const yardAHtml = makeCardHtml(YARD_A.logo, 4, [
      {
        headingHtml: " &#39;14 HONDA ACCORD ",
        vin: "1HGCR2F54EA012026",
        stock: "A1",
        href: "/VehicleDealerShowParts/4573/9101",
      },
      {
        headingHtml: " &#39;15 TOYOTA CAMRY ",
        vin: "4T1BF1FK7FU000001",
        stock: "A2",
        href: "/VehicleDealerShowParts/4573/9102",
      },
      {
        headingHtml: " &#39;16 NISSAN ALTIMA ",
        vin: "1N4AL3AP3GC000002",
        stock: "A3",
        href: "/VehicleDealerShowParts/4573/9103",
      },
      {
        headingHtml: " &#39;19  CIVIC ",
        vin: "19XFC2F69KE019875",
        stock: "A4",
        href: "/VehicleDealerShowParts/4573/9104",
      },
    ]);

    const yardBHtml = makeCardHtml(YARD_B.logo, 1, [
      {
        headingHtml: " &#39;18 ACURA MDX ",
        vin: "5J8YD3H36JL001078",
        stock: "B1",
        href: "/VehicleDealerShowParts/4081/9201",
      },
    ]);

    let vpicAttempts = 0;

    const http = createHttpTransportAdapter(async (input) => {
      const url = input instanceof URL ? input.href : input;

      if (url === VPIC_DECODE_BATCH_URL) {
        vpicAttempts += 1;

        return new Response("Too Many Requests", {
          status: 429,
          headers: { "retry-after": "120", "content-type": "text/plain" },
        });
      }

      if (url.includes("leblancsauto")) {
        return new Response(yardAHtml, {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }

      return new Response(yardBHtml, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    });

    const partStore = createInMemoryPartStore();

    const transports: TransportRegistry = {
      adapters: new Map<TransportKind, TransportAdapter>([["http", http]]),
    };

    let clockMs = Date.parse(`${DAY}T06:00:00.000Z`);
    let cursor: EngineCursorEnvelope | null = null;
    let deferCount = 0;
    let finalOutcome: ChunkRunOutcome | null = null;

    for (let step = 0; step < 6; step += 1) {
      const out: ChunkRunOutcome = await Effect.runPromise(
        runEngineChunk({
          definition: source,
          day: DAY,
          runId: "hollander-vpic-persistent-429",
          cursor,
          partStore,
          transports,
          now: () => clockMs,
          sleep: (ms) => Effect.sync(() => void (clockMs += ms)),
        }),
      );

      if (ChunkRunOutcome.$is("Defer")(out)) {
        deferCount += 1;
        clockMs += out.deferMs;
        cursor = out.cursor;
        continue;
      }

      if (ChunkRunOutcome.$is("Continue")(out)) {
        cursor = out.cursor;
        continue;
      }

      finalOutcome = out;
      break;
    }

    expect(vpicAttempts).toBe(3);
    expect(deferCount).toBe(2);
    expect(finalOutcome !== null && ChunkRunOutcome.$is("Complete")(finalOutcome)).toBe(true);

    if (finalOutcome === null || !ChunkRunOutcome.$is("Complete")(finalOutcome)) return;

    const byCode = new Map(
      finalOutcome.outcomes.map((o) => [
        VerifiedYardOutcomes.$is("AcceptedYard")(o) ? o.yard.code : o.code,
        o,
      ]),
    );

    const aOut = byCode.get(YARD_A.code);
    const bOut = byCode.get(YARD_B.code);
    expect(aOut !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(aOut)).toBe(true);
    expect(bOut !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(bOut)).toBe(true);

    const published = (
      await Effect.runPromise(
        Effect.forEach(finalOutcome.vehicleParts, (ref) =>
          EngineProgress.readVehiclePart(partStore, ref),
        ),
      )
    ).flat();

    expect(published.map((e) => `${e.vehicle.locationCode}:${e.vehicle.vin}`).sort()).toEqual([
      "leblancsauto:1HGCR2F54EA012026",
      "leblancsauto:1N4AL3AP3GC000002",
      "leblancsauto:4T1BF1FK7FU000001",
      "vatchers:5J8YD3H36JL001078",
    ]);
    expect(finalOutcome.diagnostics.rejectedDetails).toHaveLength(1);
    expect(finalOutcome.diagnostics.rejectedDetails[0]?.reason).toBe("missing-make");
  });

  test("marks vPIC degraded for the rest of the run after persistent 429 so remaining batches and later yards skip vPIC POSTs", async () => {
    const source = createHollanderStoresSource({
      source: "hollanderstores",
      baseUrl: "https://leblancsauto.hollanderstores.com",
      yards: [YARD_A, YARD_B],
    });

    const validVin = (prefix8: string, suffix8: string): string => {
      for (const check of "0123456789X") {
        const candidate = `${prefix8}${check}${suffix8}`;

        if (inventoryVinWithCheckDigit(candidate, "") === candidate) return candidate;
      }

      throw new Error(`No valid ISO 3779 check digit for ${prefix8}_${suffix8}.`);
    };

    // Yard A: 130 native-make cars + 52 blank-make cars (2 vPIC batches: 50 + 2; 52/182 = 28.6% <= 30%).
    const yardACards: SyntheticCard[] = [];

    for (let i = 0; i < 130; i += 1) {
      const seq = String(i + 1).padStart(3, "0");

      yardACards.push({
        headingHtml: " &#39;14 HONDA ACCORD ",
        vin: validVin("1HGCR2F5", `EA100${seq}`),
        stock: `AN-${seq}`,
        href: `/VehicleDealerShowParts/4573/${1000 + i}`,
      });
    }

    for (let i = 0; i < 52; i += 1) {
      const seq = String(i + 1).padStart(3, "0");

      yardACards.push({
        headingHtml: " &#39;19  CIVIC ",
        vin: validVin("19XFC2F6", `KE700${seq}`),
        stock: `AB-${seq}`,
        href: `/VehicleDealerShowParts/4573/${2000 + i}`,
      });
    }

    const yardAHtml = makeCardHtml(YARD_A.logo, yardACards.length, yardACards);

    // Yard B: 4 native-make cars + 1 blank-make car known from priorRun + 1 unknown blank-make car (1/6 = 16.7% <= 30%).
    const knownPriorBlankVin = validVin("JM3KFBCM", "J0800001");
    const unknownYardBBlankVin = validVin("JM3KFBCM", "J0800002");

    const yardBHtml = makeCardHtml(YARD_B.logo, 6, [
      {
        headingHtml: " &#39;18 ACURA MDX ",
        vin: "5J8YD3H36JL001078",
        stock: "BN-1",
        href: "/VehicleDealerShowParts/4081/3001",
      },
      {
        headingHtml: " &#39;15 TOYOTA CAMRY ",
        vin: "4T1BF1FK7FU000001",
        stock: "BN-2",
        href: "/VehicleDealerShowParts/4081/3002",
      },
      {
        headingHtml: " &#39;16 NISSAN ALTIMA ",
        vin: "1N4AL3AP3GC000002",
        stock: "BN-3",
        href: "/VehicleDealerShowParts/4081/3003",
      },
      {
        headingHtml: " &#39;14 HONDA ACCORD ",
        vin: "1HGCR2F54EA012026",
        stock: "BN-4",
        href: "/VehicleDealerShowParts/4081/3004",
      },
      {
        headingHtml: " &#39;18  CX-5 ",
        vin: knownPriorBlankVin,
        stock: "BP-1",
        href: "/VehicleDealerShowParts/4081/3005",
      },
      {
        headingHtml: " &#39;18  CX-5 ",
        vin: unknownYardBBlankVin,
        stock: "BB-1",
        href: "/VehicleDealerShowParts/4081/3006",
      },
    ]);

    const priorKnownVehicle: CensusVehicle = {
      source: "hollanderstores",
      vin: knownPriorBlankVin,
      year: 2018,
      make: "Mazda",
      model: "CX-5",
      color: null,
      stockNumber: "BP-1",
      imageUrl: null,
      availableDate: "2026-12-20",
      locationCode: YARD_B.code,
      locationName: YARD_B.name,
      locationCity: YARD_B.city,
      state: "Newfoundland and Labrador",
      stateAbbr: "NL",
      lat: YARD_B.lat,
      lng: YARD_B.lng,
      section: null,
      row: null,
      space: null,
      detailsUrl: "https://vatchers.hollanderstores.com/VehicleDealerShowParts/4081/3005",
      partsUrl: "https://vatchers.hollanderstores.com/VehicleDealerShowParts/4081/3005",
      pricesUrl: null,
      engine: null,
      trim: null,
      transmission: null,
    };

    let vpicAttempts = 0;

    const http = createHttpTransportAdapter(async (input) => {
      const url = input instanceof URL ? input.href : input;

      if (url === VPIC_DECODE_BATCH_URL) {
        vpicAttempts += 1;

        return new Response("Too Many Requests", {
          status: 429,
          headers: { "retry-after": "3600", "content-type": "text/plain" },
        });
      }

      if (url.includes("leblancsauto")) {
        return new Response(yardAHtml, {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }

      return new Response(yardBHtml, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    });

    const partStore = createInMemoryPartStore();

    const transports: TransportRegistry = {
      adapters: new Map<TransportKind, TransportAdapter>([["http", http]]),
    };

    let clockMs = Date.parse(`${DAY}T06:00:00.000Z`);
    let cursor: EngineCursorEnvelope | null = null;
    let deferCount = 0;
    let finalOutcome: ChunkRunOutcome | null = null;

    for (let step = 0; step < 10; step += 1) {
      const out: ChunkRunOutcome = await Effect.runPromise(
        runEngineChunk({
          definition: source,
          day: DAY,
          runId: "hollander-vpic-run-level-429-degrade",
          cursor,
          partStore,
          transports,
          priorState: {
            priorCountsByYard: new Map([[YARD_B.code, 1]]),
            priorVehiclesByYard: new Map([[YARD_B.code, [priorKnownVehicle]]]),
          },
          now: () => clockMs,
          sleep: (ms) => Effect.sync(() => void (clockMs += ms)),
        }),
      );

      if (ChunkRunOutcome.$is("Defer")(out)) {
        deferCount += 1;
        clockMs += out.deferMs;
        cursor = out.cursor;
        continue;
      }

      if (ChunkRunOutcome.$is("Continue")(out)) {
        cursor = out.cursor;
        continue;
      }

      finalOutcome = out;
      break;
    }

    // Only Yard A's first vPIC batch ran (3 attempts / 2 defers); batch 1 and Yard B sent 0 vPIC POSTs.
    expect(vpicAttempts).toBe(3);
    expect(deferCount).toBe(2);
    expect(finalOutcome !== null && ChunkRunOutcome.$is("Complete")(finalOutcome)).toBe(true);

    if (finalOutcome === null || !ChunkRunOutcome.$is("Complete")(finalOutcome)) return;

    const byCode = new Map(
      finalOutcome.outcomes.map((o) => [
        VerifiedYardOutcomes.$is("AcceptedYard")(o) ? o.yard.code : o.code,
        o,
      ]),
    );

    const aOut = byCode.get(YARD_A.code);
    const bOut = byCode.get(YARD_B.code);
    expect(aOut !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(aOut)).toBe(true);
    expect(bOut !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(bOut)).toBe(true);

    const published = (
      await Effect.runPromise(
        Effect.forEach(finalOutcome.vehicleParts, (ref) =>
          EngineProgress.readVehiclePart(partStore, ref),
        ),
      )
    ).flat();

    // 130 native Yard A + 4 native Yard B + 1 prior-make Yard B = 135 published.
    expect(published).toHaveLength(135);
    expect(
      published.some((e) => e.vehicle.vin === knownPriorBlankVin && e.vehicle.make === "Mazda"),
    ).toBe(true);
    expect(published.some((e) => e.vehicle.vin === unknownYardBBlankVin)).toBe(false);

    // 52 Yard A blank-make + 1 Yard B unknown blank-make = 53 rejected as missing-make.
    expect(finalOutcome.diagnostics.rejectedDetails).toHaveLength(53);
    expect(finalOutcome.diagnostics.rejectedDetails.every((d) => d.reason === "missing-make")).toBe(
      true,
    );

    const unpackedCursor = await Effect.runPromise(
      EngineProgress.unpackCursor(finalOutcome.cursor, partStore, {
        source: "hollanderstores",
        runId: "hollander-vpic-run-level-429-degrade",
      }),
    );

    expect(unpackedCursor.sourceState).toEqual({ vpicBatches: {}, vpicDegraded: true });
  });
});
