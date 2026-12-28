import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import {
  documentedOverride,
  type CensusVehicle,
  type IngestionDay,
  type PriorRunSnapshot,
  type TransportKind,
} from "../engine/public.ts";
import { ChunkRunOutcome, runEngineChunk } from "../engine/runner.ts";
import {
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
});
