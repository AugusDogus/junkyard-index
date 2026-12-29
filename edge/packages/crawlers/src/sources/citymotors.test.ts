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
import { CITYMOTORS_SOURCE, type CitymotorsRow } from "./citymotors.ts";

const DAY: IngestionDay = "2026-12-29";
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
  const ld = opts?.badOwner ? OWNER_LD.replace("2150 West St", "999 Other Rd") : OWNER_LD;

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
  test("configures browser transport, /cdn-cgi/trace bootstrap, 45s timeout, maxPagesPerChunk=3, and floor 57", () => {
    expect(CITYMOTORS_SOURCE.site.transport).toBe("browser");
    expect(CITYMOTORS_SOURCE.site.sessionBootstrap).toEqual({
      url: `${ORIGIN}/cdn-cgi/trace`,
      acceptStatuses: [200],
    });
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
        entry(`${ORIGIN}/cdn-cgi/trace`, "fl=1\n"),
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
    expect(result.requestsServed).toBe(4);
    expect(result.cursorExceededSoftLimit).toBe(false);
  });

  test("warm incremental carry skips unchanged detail GETs, refreshes catalog photo, and drops departed priors", async () => {
    const updatedPhoto = `${ORIGIN}/wp-content/uploads/2026/12/new-corvette.jpg`;

    const cards = [
      { url: `${ORIGIN}/cars/2020-corvette/`, title: "2020 CORVETTE", imageUrl: updatedPhoto },
      {
        url: `${ORIGIN}/cars/2023-bmw-m340i/`,
        title: "2023 BMW M340i",
        imageUrl: `${ORIGIN}/wp-content/uploads/2026/03/m340i.jpg`,
      },
    ];

    const carriedCorvette: CensusVehicle = {
      source: "citymotors",
      vin: "1G1Y82D45L5118601",
      year: 2020,
      make: "Chevrolet",
      sourceMake: "Chevrolette",
      model: "Corvette",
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
      detailsUrl: `${ORIGIN}/cars/2020-corvette/`,
      partsUrl: null,
      pricesUrl: null,
      engine: null,
      trim: null,
      transmission: null,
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
      priorCountsByYard: new Map([["river-grove", 2]]),
      priorVehiclesByYard: new Map([["river-grove", [carriedCorvette, departedPrior]]]),
    };

    const recording: RecordedRun = {
      source: "citymotors",
      day: DAY,
      runId: "citymotors-warm",
      pages: [
        entry(`${ORIGIN}/cdn-cgi/trace`, "fl=1\n"),
        entry(CATALOG_URL, makeCatalogHtml(cards)),
        entry(
          `${ORIGIN}/cars/2023-bmw-m340i/`,
          makeDetailHtml({
            url: `${ORIGIN}/cars/2023-bmw-m340i/`,
            heading: "2023 BMW M340i",
            year: "2023",
            make: "BMW",
            model: "M340i",
            vin: "3MW49FS01P8C90866",
          }),
        ),
      ],
    };

    const result = await Effect.runPromise(
      replayRecordedRun({ definition: TEST_SOURCE, recording, priorState }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);
    expect(result.requestsServed).toBe(3);

    const byVin = new Map(result.vehicles.map((v) => [v.vehicle.vin, v.vehicle]));
    expect([...byVin.keys()].sort()).toEqual(["1G1Y82D45L5118601", "3MW49FS01P8C90866"]);
    expect(byVin.get("1G1Y82D45L5118601")?.imageUrl).toBe(updatedPhoto);
  });

  test("fails closed on owner change, non-32 non-final page, non-Available status, and truncated HTML", async () => {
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
        name: "JSON-LD owner address changed",
        pages: [
          entry(`${ORIGIN}/cdn-cgi/trace`, "fl=1\n"),
          entry(CATALOG_URL, makeCatalogHtml([card], { badOwner: true })),
        ],
      },
      {
        name: "non-final page with fewer than 32 cards",
        pages: [
          entry(`${ORIGIN}/cdn-cgi/trace`, "fl=1\n"),
          entry(CATALOG_URL, makeCatalogHtml([card], { page: 1, lastPage: 2 })),
        ],
      },
      {
        name: "detail status changed from Available",
        pages: [
          entry(`${ORIGIN}/cdn-cgi/trace`, "fl=1\n"),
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
              statusText: "Sold",
            }),
          ),
        ],
      },
      {
        name: "truncated catalog HTML",
        pages: [
          entry(`${ORIGIN}/cdn-cgi/trace`, "fl=1\n"),
          entry(CATALOG_URL, makeCatalogHtml([card]).replace(/<\/html>/iu, "")),
        ],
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
