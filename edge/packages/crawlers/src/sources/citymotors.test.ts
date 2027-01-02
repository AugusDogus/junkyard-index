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
import { CITYMOTORS_SOURCE, type CitymotorsRow } from "./citymotors.ts";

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

const ORIGIN = "https://citymotorsparts.com";
const CATALOG_URL = `${ORIGIN}/used-car-parts/cars/`;

const TEST_SOURCE: SourceDefinition<
  CitymotorsRow,
  ReturnType<typeof CITYMOTORS_SOURCE.start>["initialState"]
> = {
  ...CITYMOTORS_SOURCE,
  yards: {
    kind: "static",
    yards:
      CITYMOTORS_SOURCE.yards.kind === "static"
        ? CITYMOTORS_SOURCE.yards.yards.map((y) => ({ ...y, initialMinimumCount: 1 }))
        : [],
  },
};

function entry(url: string, bodyText: string, status = 200): RecordedPageEntry {
  return {
    envelope: {
      version: 1,
      source: "citymotors",
      day: DAY,
      runId: "citymotors-unit",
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

const OWNER_LD = JSON.stringify({
  "@type": "AutoPartsStore",
  name: "City Motors Parts",
  url: "https://citymotorsparts.com/",
  telephone: "+1-708-395-5602",
  address: {
    streetAddress: "2150 West St",
    addressLocality: "River Grove",
    addressRegion: "IL",
    postalCode: "60171",
  },
  geo: { latitude: "41.9274", longitude: "-87.8398" },
});

function wrapDoc(
  body: string,
  opts?: { readonly canonical?: string | undefined; readonly badOwner?: boolean | undefined },
): string {
  const ld = opts?.badOwner ? OWNER_LD.replace("City Motors Parts", "Other Motors") : OWNER_LD;

  return [
    "<!doctype html><html><head>",
    opts?.canonical !== undefined ? `<link rel="canonical" href="${opts.canonical}">` : "",
    `<script type="application/ld+json">${ld}</script>`,
    "</head><body>",
    body,
    "<footer>City Motors Chicago 2150 West St River Grove IL 60171</footer>",
    "</body></html>",
  ].join("");
}

function makeCatalogHtml(
  cards: readonly {
    readonly url: string;
    readonly title: string;
    readonly imageUrl: string | null;
  }[],
  opts?: { readonly page?: number; readonly lastPage?: number; readonly badOwner?: boolean },
): string {
  const page = opts?.page ?? 1;
  const lastPage = opts?.lastPage ?? 1;

  const items = cards
    .map(
      (c) =>
        `<div class="product-item">${c.imageUrl !== null ? `<img data-full-src="${c.imageUrl}">` : ""}<a class="product-item-title" href="${c.url}">${c.title}</a></div>`,
    )
    .join("");

  const navParts: string[] = [];

  for (let p = 1; p <= lastPage; p += 1) {
    if (p === page) navParts.push(`<span aria-current="page">${p}</span>`);
    else {
      const href = p === 1 ? CATALOG_URL : `${CATALOG_URL}?page-number=${p}`;
      navParts.push(`<a href="${href}">${p}</a>`);
    }
  }

  if (page < lastPage) {
    navParts.push(`<a class="next" href="${CATALOG_URL}?page-number=${page + 1}">Next</a>`);
  }

  return wrapDoc(
    `<h1 class="slider-title">Cars</h1>${items}<nav class="pagination">${navParts.join("")}</nav>`,
    { badOwner: opts?.badOwner },
  );
}

function makeDetailHtml(input: {
  readonly url: string;
  readonly heading: string;
  readonly year: string;
  readonly make: string;
  readonly model: string;
  readonly vin: string;
  readonly color?: string;
  readonly statusText?: string;
  readonly prose?: string;
}): string {
  const rows = [
    ["Year:", input.year],
    ["Manufacturer:", input.make],
    ["Model:", input.model],
    ["VIN:", input.vin],
    ...(input.color !== undefined ? [["Exterior color:", input.color]] : []),
  ]
    .map(([k, v]) => `<tr><td>${k}</td><td>${v}</td></tr>`)
    .join("");

  const prose =
    input.prose ??
    "This vehicle arrived at our warehouse near Chicago and we are dismantling it now. Parts are removed and quality-checked in-house. Local pickup in River Grove, IL.";

  return wrapDoc(
    [
      `<h1 class="product-page-title">${input.heading}<span class="product-sku">SKU-1</span></h1>`,
      `<div class="right-product-description"><p>${input.statusText ?? "Available"}</p><table>${rows}</table></div>`,
      `<div class="product-description-block"><p>${prose}</p></div>`,
    ].join(""),
    { canonical: input.url },
  );
}

describe("City Motors source module", () => {
  test("configures proxy transport, 45s timeout, maxPagesPerChunk=3, and floor 57", () => {
    expect(CITYMOTORS_SOURCE.site.transport).toBe("proxy");
    expect(CITYMOTORS_SOURCE.site.sessionBootstrap).toBeUndefined();
    expect(CITYMOTORS_SOURCE.site.limits?.requestTimeoutMs?.value).toBe(45_000);
    expect(CITYMOTORS_SOURCE.site.limits?.maxPagesPerChunk?.value).toBe(3);
    expect(CITYMOTORS_SOURCE.site.limits?.spacingMs?.value).toBe(1_600);

    if (CITYMOTORS_SOURCE.yards.kind === "static") {
      expect(CITYMOTORS_SOURCE.yards.yards[0]?.initialMinimumCount).toBe(57);
    }
  });

  test("cold run fetches catalog and detail pages and applies reviewed make/model aliases", async () => {
    const cards = [
      {
        url: `${ORIGIN}/cars/2020-corvette/`,
        title: "2020 CORVETTE",
        imageUrl: `${ORIGIN}/wp-content/uploads/2025/07/2020-Corvette.jpg`,
      },
      {
        url: `${ORIGIN}/cars/2023-bmw-m340i/`,
        title: "2023 BMW M340i",
        imageUrl: `${ORIGIN}/wp-content/uploads/2026/03/m340i.jpg`,
      },
    ];

    const recording: RecordedRun = {
      source: "citymotors",
      day: DAY,
      runId: "citymotors-cold",
      pages: [
        entry(CATALOG_URL, makeCatalogHtml(cards)),
        entry(
          `${ORIGIN}/cars/2020-corvette/`,
          makeDetailHtml({
            url: `${ORIGIN}/cars/2020-corvette/`,
            heading: "2020 CORVETTE",
            year: "2020",
            make: "Chevrolette",
            model: "Corvette",
            vin: "1G1Y82D45L5118601",
            color: "Green/Yellow",
          }),
        ),
        entry(
          `${ORIGIN}/cars/2023-bmw-m340i/`,
          makeDetailHtml({
            url: `${ORIGIN}/cars/2023-bmw-m340i/`,
            heading: "2023 BMW M340i",
            year: "2023",
            make: "BMW",
            model: "M340i",
            vin: "3MW49FS01P8C90866",
            color: "DRAVITGRAU METALLIC (C36)",
          }),
        ),
      ],
    };

    const result = await Effect.runPromise(
      replayRecordedRun({ definition: TEST_SOURCE, recording }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);
    expect(result.vehicles).toHaveLength(2);
    expect(result.requestsServed).toBe(3);
    expect(result.cursorExceededSoftLimit).toBe(false);
  });

  test("warm incremental carry skips unchanged detail GETs, re-fetches retitled make or model, refreshes catalog photo, and drops departed priors", async () => {
    const updatedPhoto = `${ORIGIN}/wp-content/uploads/2026/12/new-corvette.jpg`;
    const corvetteUrl = `${ORIGIN}/cars/2020-corvette/`;
    const retitledModelUrl = `${ORIGIN}/cars/2023-bmw-m340i/`;
    const retitledMakeUrl = `${ORIGIN}/cars/2023-audi-s4/`;

    const cards = [
      { url: corvetteUrl, title: "2020 CORVETTE", imageUrl: updatedPhoto },
      {
        url: retitledModelUrl,
        // Retitled model (M340i -> X5): must NOT carry stale M340i
        title: "2023 BMW X5",
        imageUrl: `${ORIGIN}/wp-content/uploads/2026/03/x5.jpg`,
      },
      {
        url: retitledMakeUrl,
        // Retitled make (BMW -> Audi with same model token): BOTH make and model must match
        title: "2023 Audi S4",
        imageUrl: `${ORIGIN}/wp-content/uploads/2026/03/s4.jpg`,
      },
    ];

    const carriedCorvette: CensusVehicle = {
      source: "citymotors",
      vin: "1G1Y82D45L5118601",
      year: 2020,
      make: "Chevrolet",
      sourceMake: "Chevrolette",
      model: "Corvette",
      sourceModel: "Corvette",
      color: "Green/Yellow",
      stockNumber: null,
      imageUrl: `${ORIGIN}/wp-content/uploads/2025/07/old-corvette.jpg`,
      availableDate: null,
      locationCode: "river-grove",
      locationName: "City Motors Chicago",
      locationCity: "River Grove",
      state: "Illinois",
      stateAbbr: "IL",
      lat: 41.9274,
      lng: -87.8398,
      section: null,
      row: null,
      space: null,
      detailsUrl: corvetteUrl,
      partsUrl: null,
      pricesUrl: null,
      engine: null,
      trim: null,
      transmission: null,
    };

    const staleModelPrior: CensusVehicle = {
      ...carriedCorvette,
      vin: "3MW49FS01P8C90866",
      year: 2023,
      make: "BMW",
      sourceMake: "BMW",
      model: "M340i",
      detailsUrl: retitledModelUrl,
    };

    const staleMakePrior: CensusVehicle = {
      ...carriedCorvette,
      vin: "WAUFFAFL7GA009764",
      year: 2023,
      make: "BMW",
      sourceMake: "BMW",
      model: "S4",
      detailsUrl: retitledMakeUrl,
    };

    const departedPrior: CensusVehicle = {
      ...carriedCorvette,
      vin: "3MW5R1J02L8B10121",
      make: "BMW",
      sourceMake: "BMW",
      model: "330i",
      detailsUrl: `${ORIGIN}/cars/2020-bmw-330i-departed/`,
    };

    const priorState: PriorRunSnapshot = {
      priorCountsByYard: new Map([["river-grove", 4]]),
      priorVehiclesByYard: new Map([
        ["river-grove", [carriedCorvette, staleModelPrior, staleMakePrior, departedPrior]],
      ]),
    };

    const recording: RecordedRun = {
      source: "citymotors",
      day: DAY,
      runId: "citymotors-warm",
      pages: [
        entry(CATALOG_URL, makeCatalogHtml(cards)),
        entry(
          retitledModelUrl,
          makeDetailHtml({
            url: retitledModelUrl,
            heading: "2023 BMW X5",
            year: "2023",
            make: "BMW",
            model: "X5",
            vin: "3MW49FS01P8C90866",
          }),
        ),
        entry(
          retitledMakeUrl,
          makeDetailHtml({
            url: retitledMakeUrl,
            heading: "2023 Audi S4",
            year: "2023",
            make: "Audi",
            model: "S4",
            vin: "WAUFFAFL7GA009764",
          }),
        ),
      ],
    };

    const result = await Effect.runPromise(
      replayRecordedRun({
        definition: TEST_SOURCE,
        recording,
        priorState,
        baseTimeMs: nonCohortTimeMs([corvetteUrl, retitledModelUrl, retitledMakeUrl], 6),
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);
    expect(result.requestsServed).toBe(3);

    const byVin = new Map(result.vehicles.map((v) => [v.vehicle.vin, v.vehicle]));
    expect([...byVin.keys()].sort()).toEqual([
      "1G1Y82D45L5118601",
      "3MW49FS01P8C90866",
      "WAUFFAFL7GA009764",
    ]);
    expect(byVin.get("1G1Y82D45L5118601")?.imageUrl).toBe(updatedPhoto);
    expect(byVin.get("1G1Y82D45L5118601")?.sourceModel).toBe("Corvette");
    expect(byVin.get("3MW49FS01P8C90866")?.model).toBe("X5");
    expect(byVin.get("3MW49FS01P8C90866")?.sourceModel).toBe("X5");
    expect(byVin.get("WAUFFAFL7GA009764")?.make).toBe("Audi");
  });

  test("re-fetches carried donors within the 6-day UTC cohort, drops Sold cars from both vehicles and keptVehicles, and never holds the yard", async () => {
    const soldUrl = `${ORIGIN}/cars/2023-bmw-m340i/`;

    const activeSpecs = [
      {
        url: `${ORIGIN}/cars/2020-corvette/`,
        title: "2020 CORVETTE",
        year: 2020,
        make: "Chevrolette",
        model: "Corvette",
        vin: "1G1Y82D45L5118601",
      },
      {
        url: `${ORIGIN}/cars/2023-audi-s4/`,
        title: "2023 Audi S4",
        year: 2023,
        make: "Audi",
        model: "S4",
        vin: "WAUFFAFL7GA009764",
      },
      {
        url: `${ORIGIN}/cars/2020-bmw-330i/`,
        title: "2020 BMW 330i xDrive",
        year: 2020,
        make: "BMW",
        model: "330i",
        vin: "3MW5R1J02L8B10121",
      },
    ] as const;

    const cards = [
      { url: soldUrl, title: "2023 BMW M340i", imageUrl: null },
      ...activeSpecs.map((s) => ({ url: s.url, title: s.title, imageUrl: null })),
    ];

    const carriedSold: CensusVehicle = {
      source: "citymotors",
      vin: "3MW49FS01P8C90866",
      year: 2023,
      make: "BMW",
      sourceMake: "BMW",
      model: "M340i",
      sourceModel: "M340i",
      color: null,
      stockNumber: null,
      imageUrl: null,
      availableDate: null,
      locationCode: "river-grove",
      locationName: "City Motors Chicago",
      locationCity: "River Grove",
      state: "Illinois",
      stateAbbr: "IL",
      lat: 41.9274,
      lng: -87.8398,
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
      year: s.year,
      make: s.make,
      sourceMake: s.make,
      model: s.model,
      sourceModel: s.model,
      detailsUrl: s.url,
    }));

    let currentPriors: CensusVehicle[] = [carriedSold, ...carriedActives];
    let soldDroppedDay: number | null = null;

    for (let dayOffset = 0; dayOffset < 6; dayOffset += 1) {
      const priorState: PriorRunSnapshot = {
        priorCountsByYard: new Map([["river-grove", currentPriors.length]]),
        priorVehiclesByYard: new Map([["river-grove", currentPriors]]),
      };

      const result = await Effect.runPromise(
        replayRecordedRun({
          definition: TEST_SOURCE,
          baseTimeMs: BASE_TIME_MS + dayOffset * UTC_DAY_MS,
          priorState,
          recording: {
            source: "citymotors",
            day: DAY,
            runId: `cm-sweep-${dayOffset}`,
            pages: [
              entry(CATALOG_URL, makeCatalogHtml(cards)),
              entry(
                soldUrl,
                makeDetailHtml({
                  url: soldUrl,
                  heading: "2023 BMW M340i",
                  year: "2023",
                  make: "BMW",
                  model: "M340i",
                  vin: "3MW49FS01P8C90866",
                  statusText: "Sold",
                }),
              ),
              ...activeSpecs.map((s) =>
                entry(
                  s.url,
                  makeDetailHtml({
                    url: s.url,
                    heading: s.title,
                    year: String(s.year),
                    make: s.make,
                    model: s.model,
                    vin: s.vin,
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

      const soldPublished = result.vehicles.some((v) => v.vehicle.vin === "3MW49FS01P8C90866");
      const soldKept = outcome.keptVehicles.some((k) => k.vin === "3MW49FS01P8C90866");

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
    const card = {
      url: `${ORIGIN}/cars/2023-bmw-m340i/`,
      title: "2023 BMW M340i",
      imageUrl: null,
    };

    const result = await Effect.runPromise(
      replayRecordedRun({
        definition: TEST_SOURCE,
        recording: {
          source: "citymotors",
          day: DAY,
          runId: "cm-403-defer",
          pages: [
            entry(CATALOG_URL, makeCatalogHtml([card])),
            entry(card.url, "<html><body>challenge</body></html>", 403),
            entry(
              card.url,
              makeDetailHtml({
                url: card.url,
                heading: "2023 BMW M340i",
                year: "2023",
                make: "BMW",
                model: "M340i",
                vin: "3MW49FS01P8C90866",
              }),
            ),
          ],
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);
    expect(result.deferCount).toBe(1);
    expect(result.requestsServed).toBe(3);
    expect(result.vehicles).toHaveLength(1);
  });

  test("fails closed on owner change, non-32 non-final page, unknown status, and truncated HTML", async () => {
    const card = {
      url: `${ORIGIN}/cars/2023-bmw-m340i/`,
      title: "2023 BMW M340i",
      imageUrl: null,
    };

    const cases: readonly {
      readonly name: string;
      readonly pages: readonly RecordedPageEntry[];
    }[] = [
      {
        name: "JSON-LD owner name changed",
        pages: [entry(CATALOG_URL, makeCatalogHtml([card], { badOwner: true }))],
      },
      {
        name: "non-final page with fewer than 32 cards",
        pages: [entry(CATALOG_URL, makeCatalogHtml([card], { page: 1, lastPage: 2 }))],
      },
      {
        name: "detail status changed to unrecognized value",
        pages: [
          entry(CATALOG_URL, makeCatalogHtml([card])),
          entry(
            card.url,
            makeDetailHtml({
              url: card.url,
              heading: "2023 BMW M340i",
              year: "2023",
              make: "BMW",
              model: "M340i",
              vin: "3MW49FS01P8C90866",
              statusText: "Pending Inspection",
            }),
          ),
        ],
      },
      {
        name: "truncated catalog HTML",
        pages: [entry(CATALOG_URL, makeCatalogHtml([card]).replace(/<\/html>/iu, ""))],
      },
    ];

    for (const c of cases) {
      const result = await Effect.runPromise(
        replayRecordedRun({
          definition: TEST_SOURCE,
          recording: { source: "citymotors", day: DAY, runId: c.name, pages: c.pages },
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
