import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import {
  YardService,
  documentedOverride,
  type CensusVehicle,
  type PriorRunSnapshot,
} from "../engine/public.ts";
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
    minimumBadgeCoverage: 0.95,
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

function makeValidVin(index: number, prefix = "1HGCM826", yearCode = "A"): string {
  const serial = String(100000 + index).slice(-6);
  const draft = `${prefix}0${yearCode}A${serial}`;

  const translit = new Map<string, number>([
    ["A", 1],
    ["B", 2],
    ["C", 3],
    ["D", 4],
    ["E", 5],
    ["F", 6],
    ["G", 7],
    ["H", 8],
    ["J", 1],
    ["K", 2],
    ["L", 3],
    ["M", 4],
    ["N", 5],
    ["P", 7],
    ["R", 9],
    ["S", 2],
    ["T", 3],
    ["U", 4],
    ["V", 5],
    ["W", 6],
    ["X", 7],
    ["Y", 8],
    ["Z", 9],
  ]);

  const weights = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2];
  let sum = 0;

  for (let i = 0; i < 17; i += 1) {
    const ch = draft[i] ?? "0";
    const val = /\d/u.test(ch) ? Number(ch) : (translit.get(ch) ?? 0);
    sum += val * (weights[i] ?? 0);
  }

  const rem = sum % 11;
  const check = rem === 10 ? "X" : String(rem);

  return `${prefix}${check}${yearCode}A${serial}`;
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
    const validVins = Array.from({ length: 10 }, (_, i) => makeValidVin(i + 1, "1HGCM826", "3"));
    const validVin = validVins[0] ?? "1HGCM82633A004352";
    const rejectedPriorVin = "2HGFA16588H500123";
    const departedVin = "3VW2B7AJ9HM123456";

    const pages = {
      [`${TEST_ORIGIN}/contact/`]: wrapDoc("<div>100 Salvage Way</div>"),
      [`${TEST_ORIGIN}/parts/makes/`]: wrapDoc(
        '<div id="iiscont"><div class="iisMakesMenu"><a href="/parts/HONDA">HONDA <span class="badge">11</span></a><a href="/parts/CHRYSLER">CHRYSLER <span class="badge">0</span></a></div></div>',
      ),
      [`${TEST_ORIGIN}/parts/HONDA`]: wrapDoc(
        '<div id="iiscont"><div id="menumodellist"><a href="/parts/HONDA/ACCORD/">ACCORD <span class="badge">10</span></a><a href="/parts/HONDA/CIVIC/">CIVIC <span class="badge">1</span></a><a href="/parts/HONDA/CR-V/">CR-V <span class="badge">0</span></a></div></div>',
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
        `<div id="iiscont"><div class="card-deck">${validVins
          .map((v, idx) =>
            classicCard({
              vin: v,
              year: "2003",
              title: "HONDA ACCORD",
              stock: `S${100 + idx}`,
              dest: `${TEST_ORIGIN}/parts/HONDA/ACCORD/S${100 + idx}/2003`,
              image:
                idx === 0
                  ? "https://da8h1v3w8q6n5.cloudfront.net/dm01/images/S100/S100_1.jpg"
                  : undefined,
            }),
          )
          .join("")}</div></div>`,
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
    expect(cold.vehicles).toHaveLength(10);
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

  test("holds yard on 12-card model truncation, half missing makes, and half-badges No Results", async () => {
    const source = makeClassicSource();

    const makeRecording = (pages: Record<string, string>, runId: string): RecordedRun => ({
      source: "chaz",
      day: "2026-12-29",
      runId,
      pages: Object.entries(pages).map(([url, bodyText]) => ({
        envelope: {
          version: 1,
          source: "chaz",
          day: "2026-12-29",
          runId,
          request: { method: "GET", url },
          response: { status: 200, finalUrl: url, headers: { "content-type": "text/html" } },
        },
        bodyText,
      })),
    });

    // Probe 1: 12-card cap on a 20-badge model (12/20 = 60% < 95% coverage floor).
    const twelveCards = Array.from({ length: 12 }, (_, i) =>
      classicCard({
        vin: makeValidVin(i + 1, "1HGCM826", "3"),
        year: "2003",
        title: "HONDA ACCORD",
        stock: `C${100 + i}`,
        dest: `${TEST_ORIGIN}/parts/HONDA/ACCORD/C${100 + i}/2003`,
      }),
    ).join("");

    const capped = await Effect.runPromise(
      replayRecordedRun({
        definition: source,
        recording: makeRecording(
          {
            [`${TEST_ORIGIN}/contact/`]: wrapDoc("<div>100 Salvage Way</div>"),
            [`${TEST_ORIGIN}/parts/makes/`]: wrapDoc(
              '<div id="iiscont"><div class="iisMakesMenu"><a href="/parts/HONDA">HONDA <span class="badge">20</span></a></div></div>',
            ),
            [`${TEST_ORIGIN}/parts/HONDA`]: wrapDoc(
              '<div id="iiscont"><div id="menumodellist"><a href="/parts/HONDA/ACCORD/">ACCORD <span class="badge">20</span></a></div></div>',
            ),
            [`${TEST_ORIGIN}/latest-arrivals/`]: wrapDoc(
              `<div class="card-deck">${classicCard({
                vin: makeValidVin(1, "1HGCM826", "3"),
                year: "2003",
                title: "HONDA ACCORD",
                stock: "C100",
                dest: `${TEST_ORIGIN}/parts/HONDA/ACCORD/C100/2003`,
              })}</div>`,
              "DM01",
              "Latest Arrivals - Demo",
            ),
            [`${TEST_ORIGIN}/parts/HONDA/ACCORD/`]: wrapDoc(
              `<div id="iiscont"><div class="card-deck">${twelveCards}</div></div>`,
            ),
          },
          "probe-12-card-cap",
        ),
        priorState: { priorCountsByYard: new Map() },
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(capped.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(capped.finalOutcome)) {
      const held = capped.finalOutcome.outcomes[0];

      expect(held !== undefined && VerifiedYardOutcomes.$is("KeptYard")(held)).toBe(true);

      if (held !== undefined && VerifiedYardOutcomes.$is("KeptYard")(held)) {
        expect(held.reason).toBe("claimed-total-mismatch");
      }
    }

    // Probe 2: Dropping half the makes relative to priorRun holds immediately on /parts/makes/.
    const priorMakes = ["Honda", "Ford", "Toyota", "Nissan", "Subaru", "Mazda"];

    const priorVehicles: CensusVehicle[] = priorMakes.flatMap((make, mIdx) =>
      Array.from({ length: 4 }, (_, i) =>
        makePriorVehicle(
          makeValidVin(mIdx * 10 + i + 1, "1HGCM826", "5"),
          `P${mIdx}${i}`,
          make,
          "MODEL",
        ),
      ),
    );

    const halfMakes = await Effect.runPromise(
      replayRecordedRun({
        definition: source,
        recording: makeRecording(
          {
            [`${TEST_ORIGIN}/contact/`]: wrapDoc("<div>100 Salvage Way</div>"),
            [`${TEST_ORIGIN}/parts/makes/`]: wrapDoc(
              '<div id="iiscont"><div class="iisMakesMenu"><a href="/parts/HONDA">HONDA <span class="badge">4</span></a><a href="/parts/FORD">FORD <span class="badge">4</span></a><a href="/parts/TOYOTA">TOYOTA <span class="badge">4</span></a></div></div>',
            ),
          },
          "probe-half-makes",
        ),
        priorState: {
          priorCountsByYard: new Map([[TEST_YARD.code, priorVehicles.length]]),
          priorVehiclesByYard: new Map([[TEST_YARD.code, priorVehicles]]),
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(halfMakes.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(halfMakes.finalOutcome)) {
      const held = halfMakes.finalOutcome.outcomes[0];

      expect(held !== undefined && VerifiedYardOutcomes.$is("KeptYard")(held)).toBe(true);

      if (held !== undefined && VerifiedYardOutcomes.$is("KeptYard")(held)) {
        expect(held.reason).toBe("below-minimum-floor");
      }
    }

    // Probe 3: Returning "No Results Found" on models holding half the badges holds at finalization.
    const tenAccordCards = Array.from({ length: 10 }, (_, i) =>
      classicCard({
        vin: makeValidVin(i + 50, "1HGCM826", "4"),
        year: "2004",
        title: "HONDA ACCORD",
        stock: `A${200 + i}`,
        dest: `${TEST_ORIGIN}/parts/HONDA/ACCORD/A${200 + i}/2004`,
      }),
    ).join("");

    const halfEmpty = await Effect.runPromise(
      replayRecordedRun({
        definition: source,
        recording: makeRecording(
          {
            [`${TEST_ORIGIN}/contact/`]: wrapDoc("<div>100 Salvage Way</div>"),
            [`${TEST_ORIGIN}/parts/makes/`]: wrapDoc(
              '<div id="iiscont"><div class="iisMakesMenu"><a href="/parts/HONDA">HONDA <span class="badge">20</span></a></div></div>',
            ),
            [`${TEST_ORIGIN}/parts/HONDA`]: wrapDoc(
              '<div id="iiscont"><div id="menumodellist"><a href="/parts/HONDA/ACCORD/">ACCORD <span class="badge">10</span></a><a href="/parts/HONDA/CIVIC/">CIVIC <span class="badge">10</span></a></div></div>',
            ),
            [`${TEST_ORIGIN}/latest-arrivals/`]: wrapDoc(
              `<div class="card-deck">${classicCard({
                vin: makeValidVin(50, "1HGCM826", "4"),
                year: "2004",
                title: "HONDA ACCORD",
                stock: "A200",
                dest: `${TEST_ORIGIN}/parts/HONDA/ACCORD/A200/2004`,
              })}</div>`,
              "DM01",
              "Latest Arrivals - Demo",
            ),
            [`${TEST_ORIGIN}/parts/HONDA/ACCORD/`]: wrapDoc(
              `<div id="iiscont"><div class="card-deck">${tenAccordCards}</div></div>`,
            ),
            [`${TEST_ORIGIN}/parts/HONDA/CIVIC/`]: wrapDoc(
              '<div id="iiscont"><h3>No Results Found. Try Browsing Our Parts Or Search Again</h3></div>',
            ),
          },
          "probe-half-no-results",
        ),
        priorState: { priorCountsByYard: new Map() },
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(halfEmpty.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(halfEmpty.finalOutcome)) {
      const held = halfEmpty.finalOutcome.outcomes[0];

      expect(held !== undefined && VerifiedYardOutcomes.$is("KeptYard")(held)).toBe(true);

      if (held !== undefined && VerifiedYardOutcomes.$is("KeptYard")(held)) {
        expect(held.reason).toBe("claimed-total-mismatch");
      }
    }
  });

  test("quarantines cross-model conflicting real VIN so wrong identity is never published", async () => {
    const source = makeClassicSource();
    const conflictVin = "19XFB2F56EE252725";

    const cleanCivicVins = Array.from({ length: 20 }, (_, i) =>
      makeValidVin(i + 200, "2HGFA165", "8"),
    );

    const pages = {
      [`${TEST_ORIGIN}/contact/`]: wrapDoc("<div>100 Salvage Way</div>"),
      [`${TEST_ORIGIN}/parts/makes/`]: wrapDoc(
        '<div id="iiscont"><div class="iisMakesMenu"><a href="/parts/ACURA">ACURA <span class="badge">1</span></a><a href="/parts/HONDA">HONDA <span class="badge">21</span></a></div></div>',
      ),
      [`${TEST_ORIGIN}/parts/ACURA`]: wrapDoc(
        '<div id="iiscont"><div id="menumodellist"><a href="/parts/ACURA/RSX/">RSX <span class="badge">1</span></a></div></div>',
      ),
      [`${TEST_ORIGIN}/parts/HONDA`]: wrapDoc(
        '<div id="iiscont"><div id="menumodellist"><a href="/parts/HONDA/CIVIC/">CIVIC <span class="badge">21</span></a></div></div>',
      ),
      [`${TEST_ORIGIN}/latest-arrivals/`]: wrapDoc(
        `<div class="card-deck">${classicCard({
          vin: cleanCivicVins[0] ?? "2HGFA16588H500123",
          year: "2008",
          title: "HONDA CIVIC",
          stock: "HC0",
          dest: `${TEST_ORIGIN}/parts/HONDA/CIVIC/HC0/2008`,
          enterDate: "2026-12-28",
        })}</div>`,
        "DM01",
        "Latest Arrivals - Demo",
      ),
      [`${TEST_ORIGIN}/parts/ACURA/RSX/`]: wrapDoc(
        `<div id="iiscont"><div class="card-deck">${classicCard({
          vin: conflictVin,
          year: "2006",
          title: "ACURA RSX",
          stock: "CON1",
          dest: `${TEST_ORIGIN}/parts/ACURA/RSX/CON1/2006`,
        })}</div></div>`,
      ),
      [`${TEST_ORIGIN}/parts/HONDA/CIVIC/`]: wrapDoc(
        `<div id="iiscont"><div class="card-deck">${[
          classicCard({
            vin: conflictVin,
            year: "2014",
            title: "HONDA CIVIC",
            stock: "CON1",
            dest: `${TEST_ORIGIN}/parts/HONDA/CIVIC/CON1/2014`,
          }),
          ...cleanCivicVins.map((v, i) =>
            classicCard({
              vin: v,
              year: "2008",
              title: "HONDA CIVIC",
              stock: `HC${i}`,
              dest: `${TEST_ORIGIN}/parts/HONDA/CIVIC/HC${i}/2008`,
            }),
          ),
        ].join("")}</div></div>`,
      ),
    };

    const recording: RecordedRun = {
      source: "chaz",
      day: "2026-12-29",
      runId: "cross-model-conflict",
      pages: Object.entries(pages).map(([url, bodyText]) => ({
        envelope: {
          version: 1,
          source: "chaz",
          day: "2026-12-29",
          runId: "cross-model-conflict",
          request: { method: "GET", url },
          response: { status: 200, finalUrl: url, headers: { "content-type": "text/html" } },
        },
        bodyText,
      })),
    };

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: source,
        recording,
        priorState: { priorCountsByYard: new Map() },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.vehicles).toHaveLength(20);
    expect(res.vehicles.some((v) => v.vehicle.vin === conflictVin)).toBe(false);
    expect(res.vehicles[0]?.vehicle.availableDate).toBe("2026-12-28");
  });

  test("quarantines rejected-row VIN conflicts and 4-row cross-page chains identically at 5 and 500 pages/chunk", async () => {
    const rejVin = makeValidVin(301, "1HGCM826", "5");
    const chainVin1 = makeValidVin(302, "1HGCM826", "6");
    const chainVin2 = makeValidVin(303, "1HGCM826", "7");
    const cleanVins = Array.from({ length: 40 }, (_, i) => makeValidVin(400 + i, "2HGFA165", "8"));
    const sharedUrl = `${TEST_ORIGIN}/parts/HONDA/ACCORD/SHARED1/2006`;

    const pages = {
      [`${TEST_ORIGIN}/contact/`]: wrapDoc("<div>100 Salvage Way</div>"),
      [`${TEST_ORIGIN}/parts/makes/`]: wrapDoc(
        '<div id="iiscont"><div class="iisMakesMenu"><a href="/parts/ACURA">ACURA <span class="badge">2</span></a><a href="/parts/HONDA">HONDA <span class="badge">43</span></a><a href="/parts/FORD">FORD <span class="badge">1</span></a></div></div>',
      ),
      [`${TEST_ORIGIN}/parts/ACURA`]: wrapDoc(
        '<div id="iiscont"><div id="menumodellist"><a href="/parts/ACURA/RSX/">RSX <span class="badge">1</span></a><a href="/parts/ACURA/TSX/">TSX <span class="badge">1</span></a></div></div>',
      ),
      [`${TEST_ORIGIN}/parts/HONDA`]: wrapDoc(
        '<div id="iiscont"><div id="menumodellist"><a href="/parts/HONDA/ACCORD/">ACCORD <span class="badge">2</span></a><a href="/parts/HONDA/CIVIC/">CIVIC <span class="badge">41</span></a></div></div>',
      ),
      [`${TEST_ORIGIN}/parts/FORD`]: wrapDoc(
        '<div id="iiscont"><div id="menumodellist"><a href="/parts/FORD/FOCUS/">FOCUS <span class="badge">1</span></a></div></div>',
      ),
      [`${TEST_ORIGIN}/latest-arrivals/`]: wrapDoc(
        `<div class="card-deck">${classicCard({
          vin: cleanVins[0] ?? "2HGFA16588H500123",
          year: "2008",
          title: "HONDA CIVIC",
          stock: "CL0",
          dest: `${TEST_ORIGIN}/parts/HONDA/CIVIC/CL0/2008`,
        })}</div>`,
        "DM01",
        "Latest Arrivals - Demo",
      ),
      // Rejected card with rejVin (bad year "BAD") contaminates rejVin on /parts/HONDA/CIVIC/.
      [`${TEST_ORIGIN}/parts/ACURA/RSX/`]: wrapDoc(
        `<div id="iiscont"><div class="card-deck">${classicCard({
          vin: rejVin,
          year: "BAD",
          title: "ACURA RSX",
          stock: "RJ1",
          dest: `${TEST_ORIGIN}/parts/ACURA/RSX/RJ1/2005`,
        })}</div></div>`,
      ),
      // 4-row chain: Row 1 (chainVin1 + U1) -> Row 2 (chainVin1 + sharedUrl) -> Row 3 (chainVin2 + sharedUrl) -> Row 4 (chainVin2 + U3).
      [`${TEST_ORIGIN}/parts/ACURA/TSX/`]: wrapDoc(
        `<div id="iiscont"><div class="card-deck">${classicCard({
          vin: chainVin1,
          year: "2006",
          title: "ACURA TSX",
          stock: "CH1",
          dest: `${TEST_ORIGIN}/parts/ACURA/TSX/CH1/2006`,
        })}</div></div>`,
      ),
      [`${TEST_ORIGIN}/parts/HONDA/ACCORD/`]: wrapDoc(
        `<div id="iiscont"><div class="card-deck">${[
          classicCard({
            vin: chainVin1,
            year: "2006",
            title: "HONDA ACCORD",
            stock: "SHARED1",
            dest: sharedUrl,
          }),
          classicCard({
            vin: chainVin2,
            year: "2006",
            title: "HONDA ACCORD",
            stock: "SHARED1",
            dest: sharedUrl,
          }),
        ].join("")}</div></div>`,
      ),
      [`${TEST_ORIGIN}/parts/FORD/FOCUS/`]: wrapDoc(
        `<div id="iiscont"><div class="card-deck">${classicCard({
          vin: chainVin2,
          year: "2007",
          title: "FORD FOCUS",
          stock: "CH4",
          dest: `${TEST_ORIGIN}/parts/FORD/FOCUS/CH4/2007`,
        })}</div></div>`,
      ),
      [`${TEST_ORIGIN}/parts/HONDA/CIVIC/`]: wrapDoc(
        `<div id="iiscont"><div class="card-deck">${[
          classicCard({
            vin: rejVin,
            year: "2008",
            title: "HONDA CIVIC",
            stock: "RJ2",
            dest: `${TEST_ORIGIN}/parts/HONDA/CIVIC/RJ2/2008`,
          }),
          ...cleanVins.map((v, i) =>
            classicCard({
              vin: v,
              year: "2008",
              title: "HONDA CIVIC",
              stock: `CL${i}`,
              dest: `${TEST_ORIGIN}/parts/HONDA/CIVIC/CL${i}/2008`,
            }),
          ),
        ].join("")}</div></div>`,
      ),
    };

    const runWithChunkSize = async (maxPagesPerChunk: number) => {
      const base = makeClassicSource();

      const def = {
        ...base,
        site: {
          ...base.site,
          limits: {
            maxPagesPerChunk: documentedOverride(
              maxPagesPerChunk,
              "Verify chunk-size invariance across conflict chains.",
            ),
            notReadMaxRatio: documentedOverride(
              0.3,
              "Allow synthetic chain rows in small test lot.",
            ),
          },
        },
      };

      const recording: RecordedRun = {
        source: "chaz",
        day: "2026-12-29",
        runId: `chain-chunk-${maxPagesPerChunk}`,
        pages: Object.entries(pages).map(([url, bodyText]) => ({
          envelope: {
            version: 1,
            source: "chaz",
            day: "2026-12-29",
            runId: `chain-chunk-${maxPagesPerChunk}`,
            request: { method: "GET", url },
            response: { status: 200, finalUrl: url, headers: { "content-type": "text/html" } },
          },
          bodyText,
        })),
      };

      return Effect.runPromise(
        replayRecordedRun({
          definition: def,
          recording,
          priorState: { priorCountsByYard: new Map() },
        }),
      );
    };

    const chunked5 = await runWithChunkSize(5);
    const chunked500 = await runWithChunkSize(500);

    expect(ChunkRunOutcome.$is("Complete")(chunked5.finalOutcome)).toBe(true);
    expect(ChunkRunOutcome.$is("Complete")(chunked500.finalOutcome)).toBe(true);

    const vins5 = chunked5.vehicles.map((v) => v.vehicle.vin).sort();
    const vins500 = chunked500.vehicles.map((v) => v.vehicle.vin).sort();

    expect(vins5).toEqual(vins500);
    expect(vins5).toHaveLength(40);
    expect(vins5).not.toContain(rejVin);
    expect(vins5).not.toContain(chainVin1);
    expect(vins5).not.toContain(chainVin2);
  });

  test("holds yard immediately when model-menu badges drop 35% below make-menu badges", async () => {
    const source = makeClassicSource();

    const pages = {
      [`${TEST_ORIGIN}/contact/`]: wrapDoc("<div>100 Salvage Way</div>"),
      [`${TEST_ORIGIN}/parts/makes/`]: wrapDoc(
        '<div id="iiscont"><div class="iisMakesMenu"><a href="/parts/HONDA">HONDA <span class="badge">20</span></a></div></div>',
      ),
      // Model menu advertises only 13 of 20 make badges (65% < 95%).
      [`${TEST_ORIGIN}/parts/HONDA`]: wrapDoc(
        '<div id="iiscont"><div id="menumodellist"><a href="/parts/HONDA/ACCORD/">ACCORD <span class="badge">13</span></a></div></div>',
      ),
    };

    const recording: RecordedRun = {
      source: "chaz",
      day: "2026-12-29",
      runId: "model-menu-badge-drop",
      pages: Object.entries(pages).map(([url, bodyText]) => ({
        envelope: {
          version: 1,
          source: "chaz",
          day: "2026-12-29",
          runId: "model-menu-badge-drop",
          request: { method: "GET", url },
          response: { status: 200, finalUrl: url, headers: { "content-type": "text/html" } },
        },
        bodyText,
      })),
    };

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: source,
        recording,
        priorState: { priorCountsByYard: new Map() },
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(res.finalOutcome)) {
      const held = res.finalOutcome.outcomes[0];

      expect(held !== undefined && VerifiedYardOutcomes.$is("KeptYard")(held)).toBe(true);

      if (held !== undefined && VerifiedYardOutcomes.$is("KeptYard")(held)) {
        expect(held.reason).toBe("claimed-total-mismatch");
      }
    }
  });

  test("fails fast on first exhausted model page during site-wide 503 instead of deferring all queued models", async () => {
    const source = makeClassicSource();

    const modelLinks = Array.from(
      { length: 25 },
      (_, i) => `<a href="/parts/HONDA/MODEL_${i}/">MODEL ${i} <span class="badge">1</span></a>`,
    ).join("");

    const staticPages = new Map<string, string>([
      [`${TEST_ORIGIN}/contact/`, wrapDoc("<div>100 Salvage Way</div>")],
      [
        `${TEST_ORIGIN}/parts/makes/`,
        wrapDoc(
          '<div id="iiscont"><div class="iisMakesMenu"><a href="/parts/HONDA">HONDA <span class="badge">25</span></a></div></div>',
        ),
      ],
      [
        `${TEST_ORIGIN}/parts/HONDA`,
        wrapDoc(`<div id="iiscont"><div id="menumodellist">${modelLinks}</div></div>`),
      ],
      [
        `${TEST_ORIGIN}/latest-arrivals/`,
        wrapDoc(
          `<div class="card-deck">${classicCard({
            vin: makeValidVin(500, "1HGCM826", "3"),
            year: "2003",
            title: "HONDA MODEL 0",
            stock: "M0",
            dest: `${TEST_ORIGIN}/parts/HONDA/MODEL_0/M0/2003`,
          })}</div>`,
          "DM01",
          "Latest Arrivals - Demo",
        ),
      ],
    ]);

    const requestedModels = new Set<string>();

    const outageFetch: FetchLike = async (input) => {
      const url = String(input);
      const body = staticPages.get(url);

      if (body !== undefined) {
        return new Response(body, { status: 200, headers: { "content-type": "text/html" } });
      }

      if (url.includes("/parts/HONDA/MODEL_")) {
        requestedModels.add(url);

        return new Response("Service Unavailable", {
          status: 503,
          headers: { "content-type": "text/html" },
        });
      }

      return new Response("Not Found", { status: 404, headers: { "content-type": "text/html" } });
    };

    const store = createInMemoryPartStore();

    const transports = {
      adapters: new Map([["http" as const, createHttpTransportAdapter(outageFetch)]]),
    };

    let cursor = null;
    let nowMs = 1_700_000_000_000;
    let defers = 0;
    let finalOutcome: ChunkRunOutcome | null = null;

    for (let step = 0; step < 20; step += 1) {
      const out: ChunkRunOutcome = await Effect.runPromise(
        runEngineChunk({
          definition: source,
          day: "2026-12-29",
          runId: "sitewide-503-failfast",
          cursor,
          partStore: store,
          transports,
          now: () => nowMs,
          sleep: () => Effect.void,
        }),
      );

      finalOutcome = out;

      if (ChunkRunOutcome.$is("Defer")(out)) {
        defers += 1;
        cursor = out.cursor;
        nowMs += out.deferMs;
      } else if (ChunkRunOutcome.$is("Continue")(out)) {
        cursor = out.cursor;
      } else {
        break;
      }
    }

    // Only the first model page exhausted (2 defers under default maxAttemptsPerPage=3),
    // then immediately returned RetryLater without touching the other 24 queued models.
    expect(requestedModels.size).toBe(1);
    expect(defers).toBe(2);
    expect(finalOutcome !== null && ChunkRunOutcome.$is("RetryLater")(finalOutcome)).toBe(true);
  });

  test("verifies expectedIisHomeUrls and exempts Elementor slides when configured", () => {
    const valid = verifyCompleteHtml(
      `<!doctype html><html><head><script>var urgid='AK01'; var iisHomeUrl='northwestautoparts.com';</script></head><body>OK</body></html>`,
      {
        origin: TEST_ORIGIN,
        requestUrl: `${TEST_ORIGIN}/`,
        expectedUrgId: "AK01",
        expectedIisHomeUrls: ["northwestautoparts.com", TEST_ORIGIN],
        strictRootTags: true,
      },
    );

    expect(valid.ok).toBe(true);

    const wrongHome = verifyCompleteHtml(
      `<!doctype html><html><head><script>var urgid='AK01'; var iisHomeUrl='other.example';</script></head><body>OK</body></html>`,
      {
        origin: TEST_ORIGIN,
        requestUrl: `${TEST_ORIGIN}/`,
        expectedUrgId: "AK01",
        expectedIisHomeUrls: ["northwestautoparts.com", TEST_ORIGIN],
        strictRootTags: true,
      },
    );

    expect(wrongHome.ok).toBe(false);

    const slidesHtml = `<div class="elementor-pagination-position-inside elementor-widget-slides" data-widget_type="slides.default"></div>`;

    expect(() =>
      assertNoContinuation(slidesHtml, { origin: TEST_ORIGIN, exemptElementorSlides: false }),
    ).toThrow();
    expect(() =>
      assertNoContinuation(slidesHtml, { origin: TEST_ORIGIN, exemptElementorSlides: true }),
    ).not.toThrow();
  });

  test("fails closed on empty classic Latest Arrivals unless allowEmptyArrivals is opted in", async () => {
    const emptyArrivalsHtml = wrapDoc(
      "<h3>No Results Found. Try Browsing Our Parts Or Search Again</h3>",
      "DM01",
      "Latest Arrivals - Demo",
    );

    const basePages = {
      [`${TEST_ORIGIN}/contact/`]: wrapDoc("<div>100 Salvage Way</div>"),
      [`${TEST_ORIGIN}/parts/makes/`]: wrapDoc(
        '<div id="iiscont"><div class="iisMakesMenu"><a href="/parts/HONDA">HONDA <span class="badge">1</span></a></div></div>',
      ),
      [`${TEST_ORIGIN}/parts/HONDA`]: wrapDoc(
        '<div id="iiscont"><div id="menumodellist"><a href="/parts/HONDA/ACCORD/">ACCORD <span class="badge">1</span></a></div></div>',
      ),
      [`${TEST_ORIGIN}/latest-arrivals/`]: emptyArrivalsHtml,
      [`${TEST_ORIGIN}/parts/HONDA/ACCORD/`]: wrapDoc(
        `<div id="iiscont"><div class="card-deck">${classicCard({
          vin: makeValidVin(601, "1HGCM826", "3"),
          year: "2003",
          title: "HONDA ACCORD",
          stock: "A601",
          dest: `${TEST_ORIGIN}/parts/HONDA/ACCORD/A601/2003`,
        })}</div></div>`,
      ),
    };

    const recording: RecordedRun = {
      source: "chaz",
      day: "2026-12-29",
      runId: "empty-arrivals-gate",
      pages: Object.entries(basePages).map(([url, bodyText]) => ({
        envelope: {
          version: 1,
          source: "chaz",
          day: "2026-12-29",
          runId: "empty-arrivals-gate",
          request: { method: "GET", url },
          response: { status: 200, finalUrl: url, headers: { "content-type": "text/html" } },
        },
        bodyText,
      })),
    };

    // Default (allowEmptyArrivals unset/false, matching chaz/denton/aplus): fails closed.
    const strictRes = await Effect.runPromise(
      replayRecordedRun({
        definition: makeClassicSource(),
        recording,
        priorState: { priorCountsByYard: new Map() },
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(strictRes.finalOutcome)).toBe(true);
  });
});
