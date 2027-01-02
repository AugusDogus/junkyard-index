import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import type {
  CensusVehicle,
  IngestionDay,
  PriorRunSnapshot,
  SourceDefinition,
} from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedPageEntry, type RecordedRun } from "../testing/replay.ts";
import { isCohortRefreshDue } from "../platforms/browser-incremental.ts";
import { SIX03_SOURCE, type Six03Row } from "./six03.ts";

const DAY: IngestionDay = "2026-12-29";
const UTC_DAY_MS = 86_400_000;
const BASE_TIME_MS = Date.parse("2026-12-29T06:00:00.000Z");

function nonCohortTimeMs(urls: readonly string[], cycleDays: number): number {
  for (let offset = 0; offset < cycleDays * 4; offset += 1) {
    const candidate = BASE_TIME_MS + offset * UTC_DAY_MS;

    if (
      urls.every(
        (url) =>
          !isCohortRefreshDue({
            detailsUrl: url,
            fetchedAtMs: candidate,
            refreshCycleDays: cycleDays,
          }),
      )
    ) {
      return candidate;
    }
  }

  return BASE_TIME_MS;
}

const ORIGIN = "https://603autosalvage.com";
const CATALOG_URL = `${ORIGIN}/parts-vehicles/`;
const CONTACT_URL = `${ORIGIN}/contact-us/`;

const TEST_SOURCE: SourceDefinition<
  Six03Row,
  ReturnType<typeof SIX03_SOURCE.start>["initialState"]
> = {
  ...SIX03_SOURCE,
  yards: {
    kind: "static",
    yards:
      SIX03_SOURCE.yards.kind === "static"
        ? SIX03_SOURCE.yards.yards.map((y) => ({ ...y, initialMinimumCount: 1 }))
        : [],
  },
};

function entry(url: string, bodyText: string, status = 200): RecordedPageEntry {
  return {
    envelope: {
      version: 1,
      source: "six03",
      day: DAY,
      runId: "six03-unit",
      request: { method: "GET", url, requestBody: null },
      response: {
        status,
        finalUrl: url,
        headers: { "content-type": "text/html; charset=utf-8" },
      },
    },
    bodyText,
  };
}

function makeContactHtml(): string {
  return [
    "<!doctype html><html><head>",
    `<link rel="canonical" href="${CONTACT_URL}">`,
    "</head><body>",
    '<header><p>603 Auto Salvage</p><a href="tel:6033927313">(603) 392-7313</a></header>',
    `<div class="contact-info-card">Visit Us 233 Main St, Plaistow, NH 03865 (603) 392-7313</div>`,
    '<iframe src="https://maps.google.com/maps?q=603+Auto+Salvage+233+Main+St+Plaistow+NH+03865&t=m&z=15&output=embed&iwloc=near"></iframe>',
    "</body></html>",
  ].join("");
}

function makeCatalogHtml(
  cards: readonly {
    readonly path: string;
    readonly make: string;
    readonly year: string;
    readonly heading: string;
    readonly image?: string | undefined;
  }[],
  embedded: readonly {
    readonly path: string;
    readonly heading: string;
    readonly stock: string;
    readonly vin: string;
    readonly ymm: string;
    readonly engine: string;
    readonly transmission: string;
    readonly color: string;
  }[] = [],
  opts?: { readonly badRuntime?: boolean; readonly extraPagination?: boolean },
): string {
  const cardHtml = cards
    .map(
      (c) =>
        `<div class="pv-card" data-make="${c.make}" data-year="${c.year}" data-title="${c.year} ${c.heading.toLowerCase()}">${c.image !== undefined ? `<div class="pv-card-img"><img src="${c.image}"></div>` : ""}<a href="${ORIGIN}${c.path}">img</a><h3><a href="${ORIGIN}${c.path}">${c.heading}</a></h3></div>`,
    )
    .join("");

  const embHtml = embedded
    .map(
      (e) =>
        `<article><h2><a href="${ORIGIN}${e.path}">${e.heading}</a></h2><p>${e.ymm} | Vehicle Record Unit Data Stock # ${e.stock} VIN ${e.vin} Mileage 120000 Year / Make / Model ${e.ymm} Engine ${e.engine} Transmission ${e.transmission} Exterior Color ${e.color} Drive Type AWD</p></article>`,
    )
    .join("");

  const runtime = opts?.badRuntime
    ? 'var a=document.getElementById("pv-custom-archive"); fetch("/api");'
    : 'var a=document.getElementById("pv-custom-archive");var m=document.querySelector("main");m.innerHTML="";m.appendChild(a);a.style.display="block";var PV_PER=24;var PV_MORE=12;function pvLoadMore(){if(added>=12)break;}';

  return [
    "<!doctype html><html><head>",
    `<link rel="canonical" href="${CATALOG_URL}">`,
    `<link rel="next" href="${CATALOG_URL}page/2/">`,
    "</head><body>",
    '<header><p>603 Auto Salvage</p><a href="tel:6033927313">(603) 392-7313</a></header>',
    `<div id="pv-custom-archive"><span>${cards.length} Vehicles</span>${cardHtml}<button id="pv-load-btn" onclick="pvLoadMore()">Load More</button>${opts?.extraPagination ? '<a href="/parts-vehicles/page/3/">Next</a>' : ""}</div>`,
    `<main>${embHtml}<nav class="navigation pagination"><a href="${CATALOG_URL}page/2/">Next &rarr;</a></nav></main>`,
    `<script>${runtime}</script>`,
    "</body></html>",
  ].join("");
}

function makeDetailHtml(input: {
  readonly path: string;
  readonly ymm: string;
  readonly vin: string;
  readonly stock: string;
  readonly color?: string;
  readonly engine?: string;
  readonly transmission?: string;
  readonly trim?: string;
  readonly image?: string;
}): string {
  const rows = [
    ["Stock #", input.stock],
    ["VIN", input.vin],
    ["Year / Make / Model", input.ymm],
    ...(input.engine !== undefined ? [["Engine", input.engine]] : []),
    ...(input.transmission !== undefined ? [["Transmission", input.transmission]] : []),
    ...(input.color !== undefined ? [["Exterior Color", input.color]] : []),
    ...(input.trim !== undefined ? [["Trim Level", input.trim]] : []),
  ]
    .map(([k, v]) => `<tr><td>${k}</td><td>${v}</td></tr>`)
    .join("");

  return [
    "<!doctype html><html><head>",
    `<link rel="canonical" href="${ORIGIN}${input.path}">`,
    "</head><body>",
    '<header><p>603 Auto Salvage</p><a href="tel:6033927313">(603) 392-7313</a></header>',
    "<main>",
    `<h1 class="entry-title">${input.ymm} | Vehicle Record</h1>`,
    '<div class="vr-container">',
    `<h1>${input.ymm}</h1>`,
    input.image !== undefined ? `<img id="main-vehicle-img" src="${input.image}">` : "",
    `<div class="vr-unit-data"><table>${rows}</table></div>`,
    "</div></main></body></html>",
  ].join("");
}

describe("603 Auto Salvage source module", () => {
  test("configures proxy transport, 403 deferral, 35s timeout, 1.6s spacing, and floor 324", () => {
    expect(SIX03_SOURCE.site.transport).toBe("proxy");
    expect(SIX03_SOURCE.site.sessionBootstrap).toBeUndefined();
    expect(SIX03_SOURCE.site.limits?.requestTimeoutMs?.value).toBe(35_000);
    expect(SIX03_SOURCE.site.limits?.spacingMs?.value).toBe(1_600);
    expect(SIX03_SOURCE.site.limits?.maxPagesPerChunk?.value).toBe(8);
    expect(SIX03_SOURCE.start().pages[0]?.deferrableStatuses).toContain(403);

    if (SIX03_SOURCE.yards.kind === "static") {
      expect(SIX03_SOURCE.yards.yards[0]?.initialMinimumCount).toBe(324);
    }
  });

  test("cold run (empty priorRun) fetches all non-embedded detail pages and parses embedded excerpts", async () => {
    const cards = [
      {
        path: "/parts-vehicles/2007-toyota-prius/",
        make: "Toyota",
        year: "2007",
        heading: "Toyota Prius",
      },
      {
        path: "/parts-vehicles/2007-land-rover-lr3/",
        make: "Land",
        year: "2007",
        heading: "Land Rover LR3",
      },
      {
        path: "/parts-vehicles/2010-honda-civic/",
        make: "Honda",
        year: "2010",
        heading: "Honda Civic",
      },
    ];

    const recording: RecordedRun = {
      source: "six03",
      day: DAY,
      runId: "six03-cold",
      pages: [
        entry(CONTACT_URL, makeContactHtml()),
        entry(
          CATALOG_URL,
          makeCatalogHtml(cards, [
            {
              path: "/parts-vehicles/2007-toyota-prius/",
              heading: "2007 Toyota Prius",
              stock: "STK100",
              vin: "JTDKB20UX77599833",
              ymm: "2007 Toyota Prius",
              engine: "1.5L",
              transmission: "CVT",
              color: "Silver",
            },
          ]),
        ),
        entry(
          `${ORIGIN}/parts-vehicles/2007-land-rover-lr3/`,
          makeDetailHtml({
            path: "/parts-vehicles/2007-land-rover-lr3/",
            ymm: "2007 Land Rover LR3",
            vin: "SALAA25427A436770",
            stock: "STK200",
            color: "Silver",
            image: `${ORIGIN}/wp-content/uploads/2026/03/lr3.jpg`,
          }),
        ),
        entry(
          `${ORIGIN}/parts-vehicles/2010-honda-civic/`,
          makeDetailHtml({
            path: "/parts-vehicles/2010-honda-civic/",
            ymm: "2010 Honda Civic",
            vin: "19XFA1F56AE036169",
            stock: "STK300",
            color: "Black",
          }),
        ),
      ],
    };

    const result = await Effect.runPromise(
      replayRecordedRun({ definition: TEST_SOURCE, recording }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);
    expect(result.vehicles).toHaveLength(3);
    expect(result.requestsServed).toBe(4);
    expect(result.cursorExceededSoftLimit).toBe(false);

    const byVin = new Map(result.vehicles.map((e) => [e.vehicle.vin, e.vehicle]));
    expect(byVin.get("SALAA25427A436770")?.make).toBe("Land Rover");
    expect(byVin.get("SALAA25427A436770")?.imageUrl).toBe(
      `${ORIGIN}/wp-content/uploads/2026/03/lr3.jpg`,
    );
  });

  test("warm incremental carry skips unchanged donor GETs, refreshes card photo, re-fetches retitled cards, and never leaks departed priors", async () => {
    const refreshedPhoto = `${ORIGIN}/wp-content/uploads/2026/12/lr3-new.jpg`;
    const lr3Url = `${ORIGIN}/parts-vehicles/2007-land-rover-lr3/`;
    const retitledUrl = `${ORIGIN}/parts-vehicles/2010-honda-civic/`;

    const cards = [
      {
        path: "/parts-vehicles/2007-land-rover-lr3/",
        make: "Land",
        year: "2007",
        heading: "Land Rover LR3 SILVER",
        image: refreshedPhoto,
      },
      {
        path: "/parts-vehicles/2010-honda-civic/",
        make: "Honda",
        year: "2010",
        // Retitled from Civic to Accord: must re-fetch detail instead of carrying stale Civic
        heading: "Honda Accord",
      },
    ];

    const carriedLr3: CensusVehicle = {
      source: "six03",
      vin: "SALAA25427A436770",
      year: 2007,
      make: "Land Rover",
      sourceMake: "Land Rover",
      model: "Discovery 3",
      sourceModel: "Land Rover LR3",
      color: "Silver (Paint Code: 737)",
      stockNumber: "STK200",
      imageUrl: `${ORIGIN}/wp-content/uploads/2026/03/lr3-old.jpg`,
      availableDate: null,
      locationCode: "plaistow",
      locationName: "603 Auto Salvage",
      locationCity: "Plaistow",
      state: "New Hampshire",
      stateAbbr: "NH",
      lat: 42.8545693,
      lng: -71.1094333,
      section: null,
      row: null,
      space: null,
      detailsUrl: lr3Url,
      partsUrl: null,
      pricesUrl: null,
      engine: "4.4L V8",
      trim: "HSE",
      transmission: "Automatic",
    };

    const priorRetitled: CensusVehicle = {
      ...carriedLr3,
      vin: "19XFA1F56AE036169",
      year: 2010,
      make: "Honda",
      model: "Civic",
      detailsUrl: retitledUrl,
    };

    const departedPrior: CensusVehicle = {
      ...carriedLr3,
      vin: "19UUA56771A008562",
      year: 2001,
      make: "Acura",
      model: "TL",
      detailsUrl: `${ORIGIN}/parts-vehicles/2001-acura-tl-departed/`,
    };

    const priorState: PriorRunSnapshot = {
      priorCountsByYard: new Map([["plaistow", 3]]),
      priorVehiclesByYard: new Map([["plaistow", [carriedLr3, priorRetitled, departedPrior]]]),
    };

    // Note: NO recorded detail page for 2007-land-rover-lr3/: strict replay proves 0 GETs for it.
    const recording: RecordedRun = {
      source: "six03",
      day: DAY,
      runId: "six03-warm",
      pages: [
        entry(CONTACT_URL, makeContactHtml()),
        entry(CATALOG_URL, makeCatalogHtml(cards)),
        entry(
          retitledUrl,
          makeDetailHtml({
            path: "/parts-vehicles/2010-honda-civic/",
            ymm: "2010 Honda Accord",
            vin: "19XFA1F56AE036169",
            stock: "STK300",
            color: "Black",
          }),
        ),
      ],
    };

    const result = await Effect.runPromise(
      replayRecordedRun({
        definition: TEST_SOURCE,
        recording,
        priorState,
        baseTimeMs: nonCohortTimeMs([lr3Url, retitledUrl], 6),
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);
    expect(result.requestsServed).toBe(3);

    const byVin = new Map(result.vehicles.map((v) => [v.vehicle.vin, v.vehicle]));
    expect([...byVin.keys()].sort()).toEqual(["19XFA1F56AE036169", "SALAA25427A436770"]);
    expect(byVin.get("SALAA25427A436770")?.imageUrl).toBe(refreshedPhoto);
    expect(byVin.get("SALAA25427A436770")?.model).toBe("Discovery 3");
    expect(byVin.get("SALAA25427A436770")?.sourceModel).toBe("Land Rover LR3");
    expect(byVin.get("19XFA1F56AE036169")?.model).toBe("Accord");
    expect(byVin.get("19XFA1F56AE036169")?.sourceModel).toBe("Accord");

    if (ChunkRunOutcome.$is("Complete")(result.finalOutcome)) {
      const outcome = result.finalOutcome.outcomes[0];
      expect(outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)).toBe(true);

      if (outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)) {
        expect(outcome.keptVehicles).toHaveLength(0);
      }
    }
  });

  test("re-fetches carried donors within the 6-day UTC cohort and drops sold cars from both vehicles and keptVehicles across nights", async () => {
    const soldUrl = `${ORIGIN}/parts-vehicles/2007-land-rover-lr3/`;

    const activeSpecs = [
      {
        path: "/parts-vehicles/2010-honda-civic/",
        make: "Honda",
        year: "2010",
        heading: "Honda Civic",
        model: "Civic",
        vin: "19XFA1F56AE036169",
        stock: "STK300",
      },
      {
        path: "/parts-vehicles/2007-toyota-prius/",
        make: "Toyota",
        year: "2007",
        heading: "Toyota Prius",
        model: "Prius",
        vin: "JTDKB20UX77599833",
        stock: "STK301",
      },
      {
        path: "/parts-vehicles/2008-ford-escape/",
        make: "Ford",
        year: "2008",
        heading: "Ford Escape",
        model: "Escape",
        vin: "1FMCU93198KA26666",
        stock: "STK302",
      },
    ] as const;

    const cards = [
      {
        path: "/parts-vehicles/2007-land-rover-lr3/",
        make: "Land",
        year: "2007",
        heading: "Land Rover LR3",
      },
      ...activeSpecs.map((s) => ({
        path: s.path,
        make: s.make,
        year: s.year,
        heading: s.heading,
      })),
    ];

    const carriedSold: CensusVehicle = {
      source: "six03",
      vin: "SALAA25427A436770",
      year: 2007,
      make: "Land Rover",
      sourceMake: "Land Rover",
      model: "LR3",
      sourceModel: "LR3",
      color: "Silver",
      stockNumber: "STK200",
      imageUrl: null,
      availableDate: null,
      locationCode: "plaistow",
      locationName: "603 Auto Salvage",
      locationCity: "Plaistow",
      state: "New Hampshire",
      stateAbbr: "NH",
      lat: 42.8545693,
      lng: -71.1094333,
      section: null,
      row: null,
      space: null,
      detailsUrl: soldUrl,
      partsUrl: null,
      pricesUrl: null,
      engine: null,
      trim: null,
      transmission: null,
    };

    const carriedActives: CensusVehicle[] = activeSpecs.map((s) => ({
      ...carriedSold,
      vin: s.vin,
      year: Number(s.year),
      make: s.make,
      sourceMake: s.make,
      model: s.model,
      sourceModel: s.model,
      stockNumber: s.stock,
      detailsUrl: `${ORIGIN}${s.path}`,
    }));

    let currentPriors: CensusVehicle[] = [carriedSold, ...carriedActives];
    let soldDroppedDay: number | null = null;

    for (let dayOffset = 0; dayOffset < 6; dayOffset += 1) {
      const priorState: PriorRunSnapshot = {
        priorCountsByYard: new Map([["plaistow", currentPriors.length]]),
        priorVehiclesByYard: new Map([["plaistow", currentPriors]]),
      };

      const result = await Effect.runPromise(
        replayRecordedRun({
          definition: TEST_SOURCE,
          baseTimeMs: BASE_TIME_MS + dayOffset * UTC_DAY_MS,
          priorState,
          recording: {
            source: "six03",
            day: DAY,
            runId: `six03-sweep-${dayOffset}`,
            pages: [
              entry(CONTACT_URL, makeContactHtml()),
              entry(CATALOG_URL, makeCatalogHtml(cards)),
              entry(
                soldUrl,
                makeDetailHtml({
                  path: "/parts-vehicles/2007-land-rover-lr3/",
                  ymm: "2007 Land Rover LR3",
                  vin: "",
                  stock: "STK200",
                }),
              ),
              ...activeSpecs.map((s) =>
                entry(
                  `${ORIGIN}${s.path}`,
                  makeDetailHtml({
                    path: s.path,
                    ymm: `${s.year} ${s.heading}`,
                    vin: s.vin,
                    stock: s.stock,
                  }),
                ),
              ),
            ],
          },
        }),
      );

      expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);

      if (!ChunkRunOutcome.$is("Complete")(result.finalOutcome)) return;

      const outcome = result.finalOutcome.outcomes[0];
      expect(outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)).toBe(true);

      if (outcome === undefined || !VerifiedYardOutcomes.$is("AcceptedYard")(outcome)) return;

      const soldPublished = result.vehicles.some((v) => v.vehicle.vin === "SALAA25427A436770");
      const soldKept = outcome.keptVehicles.some((k) => k.vin === "SALAA25427A436770");

      expect(soldKept).toBe(false);

      if (!soldPublished && soldDroppedDay === null) {
        soldDroppedDay = dayOffset;
      }

      if (soldDroppedDay !== null) {
        expect(soldPublished).toBe(false);
        expect(soldKept).toBe(false);
        expect(result.vehicles).toHaveLength(3);
      }

      const prevByVin = new Map(currentPriors.map((v) => [v.vin, v] as const));

      const keptResolved = outcome.keptVehicles.flatMap((k) => {
        const hit = prevByVin.get(k.vin);

        return hit !== undefined ? [hit] : [];
      });

      currentPriors = [...result.vehicles.map((e) => e.vehicle), ...keptResolved];
    }

    expect(soldDroppedDay).not.toBeNull();
  });

  test("defers cleanly on a single HTTP 403 and resumes without restarting from page 1", async () => {
    const cards = [
      {
        path: "/parts-vehicles/2010-honda-civic/",
        make: "Honda",
        year: "2010",
        heading: "Honda Civic",
      },
    ];

    const detailUrl = `${ORIGIN}/parts-vehicles/2010-honda-civic/`;

    const result = await Effect.runPromise(
      replayRecordedRun({
        definition: TEST_SOURCE,
        recording: {
          source: "six03",
          day: DAY,
          runId: "six03-403-defer",
          pages: [
            entry(CONTACT_URL, makeContactHtml()),
            entry(CATALOG_URL, makeCatalogHtml(cards)),
            entry(detailUrl, "<html><body>challenge</body></html>", 403),
            entry(
              detailUrl,
              makeDetailHtml({
                path: "/parts-vehicles/2010-honda-civic/",
                ymm: "2010 Honda Civic",
                vin: "19XFA1F56AE036169",
                stock: "STK300",
              }),
            ),
          ],
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);
    expect(result.deferCount).toBe(1);
    expect(result.requestsServed).toBe(4);
    expect(result.vehicles).toHaveLength(1);
  });

  test("fails closed on owner-guard change, truncated HTML, bad reveal script, and extra pagination", async () => {
    const cards = [
      {
        path: "/parts-vehicles/2010-honda-civic/",
        make: "Honda",
        year: "2010",
        heading: "Honda Civic",
      },
    ];

    const cases: readonly {
      readonly name: string;
      readonly pages: readonly RecordedPageEntry[];
    }[] = [
      {
        name: "contact page belongs to another business",
        pages: [
          entry(CONTACT_URL, makeContactHtml().replaceAll("603 Auto Salvage", "Other Salvage")),
        ],
      },
      {
        name: "truncated catalog HTML",
        pages: [
          entry(CONTACT_URL, makeContactHtml()),
          entry(CATALOG_URL, makeCatalogHtml(cards).replace(/<\/html>/iu, "")),
        ],
      },
      {
        name: "catalog reveal runtime changed to AJAX",
        pages: [
          entry(CONTACT_URL, makeContactHtml()),
          entry(CATALOG_URL, makeCatalogHtml(cards, [], { badRuntime: true })),
        ],
      },
      {
        name: "unclassified pagination link in archive",
        pages: [
          entry(CONTACT_URL, makeContactHtml()),
          entry(CATALOG_URL, makeCatalogHtml(cards, [], { extraPagination: true })),
        ],
      },
    ];

    for (const c of cases) {
      const result = await Effect.runPromise(
        replayRecordedRun({
          definition: TEST_SOURCE,
          recording: { source: "six03", day: DAY, runId: c.name, pages: c.pages },
        }),
      );

      expect(ChunkRunOutcome.$is("Failed")(result.finalOutcome), c.name).toBe(true);
      expect(result.vehicles, c.name).toHaveLength(0);

      if (!ChunkRunOutcome.$is("Failed")(result.finalOutcome)) continue;

      const outcome = result.finalOutcome.outcomes[0];
      expect(outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome), c.name).toBe(
        true,
      );
    }
  });
});
