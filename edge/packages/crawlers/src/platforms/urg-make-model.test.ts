import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import { YardService, type CensusVehicle, type PriorRunSnapshot } from "../engine/public.ts";
import { ChunkRunOutcome, runEngineChunk } from "../engine/runner.ts";
import { createHttpTransportAdapter, type FetchLike } from "../engine/transport.ts";
import { createInMemoryPartStore, replayRecordedRun, type RecordedRun } from "../testing/replay.ts";
import { createUrgMakeModelSource } from "./urg-make-model.ts";
import {
  assertNoContinuation,
  decodeHtmlText,
  decodeUrgRouteLabel,
  encodeUrgRouteToken,
  extractBalancedElements,
  parseBrowsePath,
  parseIsoDate,
  rewriteIisModelRoute,
  verifyCompleteHtml,
} from "./urg-make-model-html.ts";
import { parseUrgDirectory, parseUrgDonorPage } from "./urg-make-model-parser.ts";

const TEST_ORIGIN = "https://example-urg.test";

const TEST_YARD = {
  code: "demo",
  name: "Demo Auto Parts",
  operator: "Demo Auto Parts",
  address: "100 Salvage Way",
  city: "Austin",
  state: "TX",
  stateName: "Texas",
  postalCode: "78701",
  lat: 30.2672,
  lng: -97.7431,
  websiteUrl: `${TEST_ORIGIN}/`,
  phone: "512-555-0100",
  email: null,
  service: YardService.resolve("central", "franklin"),
  initialMinimumCount: 1,
} as const;

function makeClassicSource() {
  return createUrgMakeModelSource({
    source: "chaz",
    expectedUrgId: "DM01",
    makesPath: "/parts/makes/",
    yard: TEST_YARD,
    site: {
      baseUrl: TEST_ORIGIN,
      platform: "urg-make-model",
      transport: "http",
    },
    deferrableStatuses: [403, 502, 503],
    ownerPages: [
      {
        key: "contact",
        path: "/contact/",
        verify: (_raw, html) =>
          decodeHtmlText(html).includes("100 Salvage Way") ? null : "Missing address.",
      },
    ],
    arrivalsPage: { path: "/latest-arrivals/" },
    documentGuard: { strictRootTags: true },
    directory: {
      style: "classic-menu",
      routePrefix: "/parts",
      requireIisCont: true,
      requireMakesMenuContainer: true,
      requireModelMenuId: true,
      allowEmptyModelMenu: true,
      excludePaths: ["/parts/makes"],
    },
    cards: {
      style: "classic",
      origin: TEST_ORIGIN,
      routePrefix: "/parts",
      maxCardsPerPage: 499,
      requireIisContOnModels: true,
      requireCardDeck: true,
      requireCarDetailsParity: true,
      imageMode: "classic-card-img-primary",
      dateLabels: ["enter date"],
      emptyMarker: "h3-no-results",
      arrivalsTitle: "Latest Arrivals - Demo",
      continuation: { origin: TEST_ORIGIN, checkPartialRangeText: true },
    },
    records: {
      imagePrefix: "https://da8h1v3w8q6n5.cloudfront.net/dm01/images/",
      imageMode: "prefix-stock-numbered",
      imageExtensions: "jpg-jpeg-png-webp",
      checkForeignCloudfrontSpill: true,
      stockRule: "optional-match-tail-if-present",
      titleRule: "prefix-or-same",
      destinationScope: "model-exact",
      allowNativeEmptyModel: "confirmed-empty",
    },
  });
}

function wrapDoc(body: string, urgid = "DM01", title = "Demo"): string {
  return `<!doctype html><html><head><title>${title}</title><script>var urgid = '${urgid}';</script></head><body>${body}</body></html>`;
}

function classicCard(input: {
  readonly vin: string;
  readonly year: string;
  readonly title: string;
  readonly stock: string;
  readonly dest: string;
  readonly image?: string | undefined;
  readonly enterDate?: string | undefined;
}): string {
  return `<div class="card-price"><div class="card-img">${
    input.image !== undefined ? `<img data-src="${input.image}" />` : ""
  }</div><div class="car-details"><b>Stock:</b> ${input.stock}<br/><b>Year:</b> ${input.year}<br/><b>Make/Model:</b> ${input.title}<br/><b>VIN:</b> ${input.vin}<br/>${
    input.enterDate !== undefined ? `<b>Enter Date:</b> ${input.enterDate}<br/>` : ""
  }</div><a href="${input.dest}">See Parts</a></div>`;
}

function makePriorVehicle(
  vin: string,
  stockNumber: string,
  make = "Honda",
  model = "ACCORD",
): CensusVehicle {
  return {
    source: "chaz",
    vin,
    year: 2018,
    make,
    model,
    color: null,
    stockNumber,
    imageUrl: null,
    availableDate: null,
    locationCode: TEST_YARD.code,
    locationName: TEST_YARD.name,
    locationCity: TEST_YARD.city,
    state: TEST_YARD.stateName,
    stateAbbr: TEST_YARD.state,
    lat: TEST_YARD.lat,
    lng: TEST_YARD.lng,
    section: null,
    row: null,
    space: null,
    detailsUrl: `${TEST_ORIGIN}/parts/HONDA/ACCORD/${stockNumber}/2018`,
    partsUrl: null,
    pricesUrl: null,
    engine: null,
    trim: null,
    transmission: null,
  };
}

describe("urg-make-model-html primitives", () => {
  test("decodes named, decimal, and hex entities including J&amp;V stock numbers", () => {
    expect(decodeHtmlText("<span>J&amp;V</span> &nbsp; &#x27;09 &apos;A&#39;")).toBe("J&V '09 'A'");
  });

  test("rewrites IIS ampersand model routes cleanly for request and donor link paths", () => {
    expect(rewriteIisModelRoute("/parts/CHRYSLER/TOWN_-and_COUNTRY/")).toEqual({
      requestPath: "/parts/CHRYSLER/TOWN_&_COUNTRY/",
      donorPath: "/parts/CHRYSLER/TOWN_and__COUNTRY/",
    });
    expect(decodeUrgRouteLabel("MERCEDES~BENZ")).toBe("MERCEDES-BENZ");
    expect(decodeUrgRouteLabel("NISSAN.DATSUN")).toBe("NISSAN/DATSUN");
    expect(encodeUrgRouteToken("NISSAN/DATSUN")).toBe("NISSAN.DATSUN");
    expect(parseIsoDate("2026-12-29")).toBe("2026-12-29");
    expect(parseIsoDate("2026-02-30")).toBeNull();
  });

  test("verifies urgid, urg_hc interstitial, and canonical path agreement", () => {
    const interstitial = `<html><head><script>document.cookie="urg_hc=1";</script></head><body></body></html>`;

    expect(
      verifyCompleteHtml(interstitial, {
        origin: TEST_ORIGIN,
        requestUrl: `${TEST_ORIGIN}/parts/makes/`,
        expectedUrgId: "AR18",
        rejectUrgHcInterstitial: true,
      }),
    ).toMatchObject({ ok: false, isOwnerFailure: true });

    const wrongUrg = wrapDoc("<div>ok</div>", "ZZ99");

    expect(
      verifyCompleteHtml(wrongUrg, {
        origin: TEST_ORIGIN,
        requestUrl: `${TEST_ORIGIN}/parts/makes/`,
        expectedUrgId: "DM01",
      }),
    ).toMatchObject({ ok: false, isOwnerFailure: true });

    const badCanonical = `<html><head><link rel="canonical" href="${TEST_ORIGIN}/parts/OTHER/" /><script>var urgid='DM01';</script></head><body>ok</body></html>`;

    expect(
      verifyCompleteHtml(badCanonical, {
        origin: TEST_ORIGIN,
        requestUrl: `${TEST_ORIGIN}/parts/makes/`,
        expectedUrgId: "DM01",
        strictRootTags: true,
        requireMatchingCanonical: true,
      }),
    ).toMatchObject({ ok: false, isOwnerFailure: true });
  });

  test("rejects pagination controls while exempting APS gallery carousel buttons", () => {
    const galleryHtml =
      '<button class="carousel-control-prev aps-gallery-carousel-control" data-bs-target="#apsPartsGalleryCarousel">Previous</button>' +
      '<button class="carousel-control-next aps-gallery-carousel-control" data-bs-target="#apsLaGalleryCarousel">Next</button>';

    expect(() =>
      assertNoContinuation(galleryHtml, { origin: TEST_ORIGIN, exemptGalleryCarousel: true }),
    ).not.toThrow();

    expect(() =>
      assertNoContinuation('<a class="page-link" href="/parts/makes/?page=2">Next</a>', {
        origin: TEST_ORIGIN,
      }),
    ).toThrow(/pagination|continuation/iu);

    expect(() =>
      assertNoContinuation("<div>Showing 1-50 of 120</div>", {
        origin: TEST_ORIGIN,
        checkPartialRangeText: true,
      }),
    ).toThrow(/Partial inventory range/iu);
  });

  test("rejects unclosed balanced tags and foreign browse paths", () => {
    expect(() => extractBalancedElements("<div><span>unclosed", "div")).toThrow(/Unclosed/iu);
    expect(parseBrowsePath("https://evil.test/parts/HONDA", TEST_ORIGIN, "/parts", 1)).toBeNull();
    expect(
      parseBrowsePath(`${TEST_ORIGIN}/parts/makes/`, TEST_ORIGIN, "/parts", 1, {
        excludePaths: ["/parts/makes"],
      }),
    ).toBeNull();
  });
});

describe("urg-make-model-parser and platform runner", () => {
  test("parses empty model directories and rejects foreign CloudFront image spill", () => {
    const emptyModelsHtml =
      '<div id="iiscont"><h3>No Results Found. Try Browsing Our Parts Or Search Again</h3></div>';

    const dir = parseUrgDirectory(
      emptyModelsHtml,
      "models",
      TEST_ORIGIN,
      {
        style: "classic-menu",
        routePrefix: "/parts",
        requireIisCont: true,
        requireModelMenuId: true,
        allowEmptyModelMenu: true,
      },
      { origin: TEST_ORIGIN },
      { path: "/parts/CHRYSLER", label: "CHRYSLER", count: 0 },
    );

    expect(dir).toEqual({ controls: [], nativeEmpty: true });

    const cardPage = parseUrgDonorPage(
      `<div id="iiscont"><div class="card-deck">${classicCard({
        vin: "1HGCM82633A004352",
        year: "2003",
        title: "HONDA ACCORD",
        stock: "S100",
        dest: `${TEST_ORIGIN}/parts/HONDA/ACCORD/S100/2003`,
        image: "https://da8h1v3w8q6n5.cloudfront.net/other/images/S100/S100_1.jpg",
      })}</div></div>`,
      {
        kind: "model",
        make: { path: "/parts/HONDA", label: "HONDA", count: 1 },
        model: { path: "/parts/HONDA/ACCORD/", label: "ACCORD", count: 1 },
      },
      {
        style: "classic",
        origin: TEST_ORIGIN,
        routePrefix: "/parts",
        maxCardsPerPage: 499,
        requireIisContOnModels: true,
        requireCardDeck: true,
        requireCarDetailsParity: true,
        imageMode: "classic-card-img-primary",
        emptyMarker: "h3-no-results",
        continuation: { origin: TEST_ORIGIN },
      },
    );

    expect(cardPage.cards).toHaveLength(1);
    expect(cardPage.cards[0]?.images).toEqual([
      "https://da8h1v3w8q6n5.cloudfront.net/other/images/S100/S100_1.jpg",
    ]);
  });

  test("runs cold and warm priorRun replays, preserves rejected prior VIN, never leaks departed cars, and recovers mid-crawl 503 deferral", async () => {
    const source = makeClassicSource();
    const validVin = "1HGCM82633A004352";
    const validVin2 = "1FAFP404X1F192837";
    const validVin3 = "1G1JC524427234567";
    const validVin4 = "JM1BK32F781123456";
    const rejectedPriorVin = "2HGFA16588H500123";
    const departedVin = "3VW2B7AJ9HM123456";

    const pages = {
      [`${TEST_ORIGIN}/contact/`]: wrapDoc("<div>100 Salvage Way</div>"),
      [`${TEST_ORIGIN}/parts/makes/`]: wrapDoc(
        '<div id="iiscont"><div class="iisMakesMenu"><a href="/parts/HONDA">HONDA <span class="badge">5</span></a><a href="/parts/CHRYSLER">CHRYSLER <span class="badge">0</span></a></div></div>',
      ),
      [`${TEST_ORIGIN}/parts/HONDA`]: wrapDoc(
        '<div id="iiscont"><div id="menumodellist"><a href="/parts/HONDA/ACCORD/">ACCORD <span class="badge">4</span></a><a href="/parts/HONDA/CIVIC/">CIVIC <span class="badge">1</span></a><a href="/parts/HONDA/CR-V/">CR-V <span class="badge">0</span></a></div></div>',
      ),
      [`${TEST_ORIGIN}/parts/CHRYSLER`]: wrapDoc(
        '<div id="iiscont"><h3>No Results Found. Try Browsing Our Parts Or Search Again</h3></div>',
      ),
      [`${TEST_ORIGIN}/latest-arrivals/`]: wrapDoc(
        `<div class="card-deck">${classicCard({
          vin: validVin,
          year: "2003",
          title: "HONDA ACCORD",
          stock: "S100",
          dest: `${TEST_ORIGIN}/parts/HONDA/ACCORD/S100/2003`,
          image: "https://da8h1v3w8q6n5.cloudfront.net/dm01/images/S100/S100_1.jpg",
          enterDate: "2026-12-28",
        })}</div>`,
        "DM01",
        "Latest Arrivals - Demo",
      ),
      [`${TEST_ORIGIN}/parts/HONDA/ACCORD/`]: wrapDoc(
        `<div id="iiscont"><div class="card-deck">${[
          classicCard({
            vin: validVin,
            year: "2003",
            title: "HONDA ACCORD",
            stock: "S100",
            dest: `${TEST_ORIGIN}/parts/HONDA/ACCORD/S100/2003`,
            image: "https://da8h1v3w8q6n5.cloudfront.net/dm01/images/S100/S100_1.jpg",
          }),
          classicCard({
            vin: validVin2,
            year: "2001",
            title: "HONDA ACCORD",
            stock: "S101",
            dest: `${TEST_ORIGIN}/parts/HONDA/ACCORD/S101/2001`,
          }),
          classicCard({
            vin: validVin3,
            year: "2002",
            title: "HONDA ACCORD",
            stock: "S102",
            dest: `${TEST_ORIGIN}/parts/HONDA/ACCORD/S102/2002`,
          }),
          classicCard({
            vin: validVin4,
            year: "2008",
            title: "HONDA ACCORD",
            stock: "S103",
            dest: `${TEST_ORIGIN}/parts/HONDA/ACCORD/S103/2008`,
          }),
        ].join("")}</div></div>`,
      ),
      // All-rejected page (valid VIN with bad year "BAD" still preserves prior VIN via badRows, without emptyUnconfirmed).
      [`${TEST_ORIGIN}/parts/HONDA/CIVIC/`]: wrapDoc(
        `<div id="iiscont"><div class="card-deck">${classicCard({
          vin: rejectedPriorVin,
          year: "BAD",
          title: "HONDA CIVIC",
          stock: "S200",
          dest: `${TEST_ORIGIN}/parts/HONDA/CIVIC/S200/2018`,
        })}</div></div>`,
      ),
      [`${TEST_ORIGIN}/parts/HONDA/CR-V/`]: wrapDoc(
        '<div id="iiscont"><h3>No Results Found. Try Browsing Our Parts Or Search Again</h3></div>',
      ),
    };

    const recordedPages: RecordedRun["pages"][number][] = [];

    for (const [url, bodyText] of Object.entries(pages)) {
      if (url.endsWith("/parts/HONDA/ACCORD/")) {
        // Inject 1 mid-crawl HTTP 503 before the 200 to verify deferral + resume.
        recordedPages.push({
          envelope: {
            version: 1,
            source: "chaz",
            day: "2026-12-29",
            runId: "test-run",
            request: { method: "GET", url },
            response: { status: 503, finalUrl: url, headers: { "content-type": "text/html" } },
          },
          bodyText: "Service Unavailable",
        });
      }

      recordedPages.push({
        envelope: {
          version: 1,
          source: "chaz",
          day: "2026-12-29",
          runId: "test-run",
          request: { method: "GET", url },
          response: { status: 200, finalUrl: url, headers: { "content-type": "text/html" } },
        },
        bodyText,
      });
    }

    const recording: RecordedRun = {
      source: "chaz",
      day: "2026-12-29",
      runId: "test-run",
      pages: recordedPages,
    };

    // 1. Cold run (empty priorRun)
    const cold = await Effect.runPromise(
      replayRecordedRun({
        definition: source,
        recording,
        priorState: { priorCountsByYard: new Map(), priorVehiclesByYard: new Map() },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(cold.finalOutcome)).toBe(true);
    expect(cold.cursorExceededSoftLimit).toBe(false);
    expect(cold.vehicles).toHaveLength(4);
    expect(cold.vehicles[0]?.vehicle.vin).toBe(validVin);
    expect(cold.vehicles[0]?.vehicle.availableDate).toBe("2026-12-28");

    // 2. Warm run (real prior + rejected prior VIN + synthetic departed car)
    const warmPrior: PriorRunSnapshot = {
      priorCountsByYard: new Map([[TEST_YARD.code, 3]]),
      priorVehiclesByYard: new Map([
        [
          TEST_YARD.code,
          [
            makePriorVehicle(validVin, "S100"),
            makePriorVehicle(rejectedPriorVin, "S200", "Honda", "CIVIC"),
            makePriorVehicle(departedVin, "DEP999", "Volkswagen", "JETTA"),
          ],
        ],
      ]),
    };

    const warm = await Effect.runPromise(
      replayRecordedRun({
        definition: source,
        recording,
        priorState: warmPrior,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(warm.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(warm.finalOutcome)) {
      const accepted = warm.finalOutcome.outcomes.find((o) =>
        VerifiedYardOutcomes.$is("AcceptedYard")(o),
      );

      expect(accepted).toBeDefined();
      expect(accepted?.keptVehicles.map((k) => k.vin)).toEqual([rejectedPriorVin]);
      expect(accepted?.keptVehicles.some((k) => k.vin === departedVin)).toBe(false);
    }

    expect(warm.vehicles.some((v) => v.vehicle.vin === departedVin)).toBe(false);
  });

  test("holds yard on owner guard failure or foreign CloudFront supplier spill", async () => {
    const source = makeClassicSource();

    const fetchLike: FetchLike = async (input) => {
      const url = String(input);

      if (url.endsWith("/contact/")) {
        return new Response(wrapDoc("<div>Wrong Address</div>"), {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      }

      return new Response("Not Found", { status: 404 });
    };

    const outcome = await Effect.runPromise(
      runEngineChunk({
        definition: source,
        day: "2026-12-29",
        runId: "owner-fail",
        cursor: null,
        partStore: createInMemoryPartStore(),
        transports: {
          adapters: new Map([["http", createHttpTransportAdapter(fetchLike)]]),
        },
        now: () => 1_700_000_000_000,
        sleep: () => Effect.void,
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(outcome)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(outcome)) {
      const heldYard = outcome.outcomes[0];

      expect(heldYard !== undefined && VerifiedYardOutcomes.$is("KeptYard")(heldYard)).toBe(true);

      if (heldYard !== undefined && VerifiedYardOutcomes.$is("KeptYard")(heldYard)) {
        expect(heldYard.reason).toBe("owner-or-config-changed");
      }
    }
  });
});
