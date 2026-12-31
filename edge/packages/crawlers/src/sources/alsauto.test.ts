import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import type { CensusVehicle, IngestionDay, PriorRunSnapshot } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedPageEntry, type RecordedRun } from "../testing/replay.ts";
import {
  ALSAUTO_CATALOG_URL,
  ALSAUTO_MINIMUM_INVENTORY_COUNT,
  ALSAUTO_SOURCE,
  ALSAUTO_YARD_DEFINITION,
  alsautoListingUrl,
  alsautoPhotoUrl,
  bidCarsLotUrl,
  indexAlsautoPriorRun,
  parseAlsautoListing,
  resolveBidCarsVin,
} from "./alsauto.ts";

const DAY: IngestionDay = "2026-12-30";
const YARD_CODE = "franklin";

interface SyntheticCard {
  readonly lot: string;
  readonly year: number;
  readonly make: string;
  readonly model: string;
  readonly acquired?: string;
  readonly detailId?: string;
  readonly photo?: string | null;
}

function cardHtml(card: SyntheticCard): string {
  const detailId = card.detailId ?? `20000${card.lot.slice(0, 5)}`;
  const detailUrl = `https://www.alsautosalvagewi.com/latest-inventory/vehicle/${detailId}`;

  const photo =
    card.photo === null
      ? null
      : (card.photo ??
        `https://cs.copart.com/v1/AUTH_svc.pdoc00001/ids-c-prod-lpp/1026/${card.lot}_ful.jpg`);

  const imgTag =
    photo === null
      ? `<img data-inventory-card-image alt="placeholder" loading="lazy">`
      : `<img src="${photo}" data-inventory-card-image data-photo-fallback="${photo}" alt="${card.year} ${card.make} ${card.model} vehicle" loading="lazy">`;

  return `<article class="inventory-card">
  <a href="${detailUrl}" class="inventory-photo" aria-label="View ${card.year} ${card.make} ${card.model}">
    ${imgTag}
  </a>
  <div class="inventory-card-content">
    <span class="inventory-card-date">${card.acquired ?? "Dec 21, 2026"}</span>
    <h3><a href="${detailUrl}">${card.year} ${card.make} ${card.model}</a></h3>
    <div class="inventory-card-meta">Lot #${card.lot}</div>
    <a class="inventory-card-action" href="${detailUrl}">VIEW VEHICLE</a>
  </div>
</article>`;
}

function listingPageHtml(cards: readonly SyntheticCard[], page: number, hasNext: boolean): string {
  const pagination = hasNext
    ? `<nav class="inventory-pagination" aria-label="Vehicle listing pages">
         <span class="inventory-page-disabled">Previous</span>
         <span>Page ${page} of ${page + 1}</span>
         <a href="${ALSAUTO_CATALOG_URL}?page=${page + 1}">Next</a>
       </nav>`
    : `<nav class="inventory-pagination" aria-label="Vehicle listing pages">
         <span class="inventory-page-disabled">Previous</span>
         <span>Page ${page} of ${page}</span>
       </nav>`;

  return `<!doctype html>
<html lang="en">
<body>
<section>
  <div class="inventory-card-grid">
    ${cards.map(cardHtml).join("\n")}
  </div>
  ${pagination}
</section>
</body>
</html>`;
}

function bidCarsHtml(input: {
  readonly lot: string;
  readonly year: number;
  readonly make: string;
  readonly model: string;
  readonly vin: string;
  readonly extraVins?: readonly string[];
  readonly bodyPadding?: number;
  readonly omitJsonLd?: boolean;
  readonly jsonLdOverrides?: Partial<{
    url: string;
    vehicleIdentificationNumber: string;
    name: string;
    manufacturer: string;
    model: string;
  }>;
}): string {
  const padBytes = input.bodyPadding ?? 1_200;
  const padding = "x".repeat(padBytes);

  const makeTitle = input.make.charAt(0) + input.make.slice(1).toLowerCase();

  const modelTitle = input.model
    .split(/\s+/u)
    .map((w) => (w.length === 0 ? w : w.charAt(0) + w.slice(1).toLowerCase()))
    .join(" ");

  const slugMake = makeTitle.replace(/\s+/g, "-");
  const slugModel = modelTitle.split(/\s+/u)[0] ?? "";

  const defaults = {
    url: `https://bid.cars/en/lot/1-${input.lot}/${input.year}-${slugMake}-${slugModel}-${input.vin}`,
    vehicleIdentificationNumber: input.vin,
    name: `${input.year} ${makeTitle} ${slugModel} | ${input.vin} | Bid History | BidCars`,
    manufacturer: makeTitle,
    model: modelTitle,
  };

  const overrides = input.jsonLdOverrides ?? {};

  const vehicleLd = {
    "@context": "https://schema.org",
    "@type": "Vehicle",
    url: overrides.url ?? defaults.url,
    name: overrides.name ?? defaults.name,
    description: `${input.year} ${makeTitle} ${modelTitle} VIN: ${overrides.vehicleIdentificationNumber ?? input.vin} Lot: 1-${input.lot}`,
    manufacturer: overrides.manufacturer ?? defaults.manufacturer,
    model: overrides.model ?? defaults.model,
    vehicleIdentificationNumber:
      overrides.vehicleIdentificationNumber ?? defaults.vehicleIdentificationNumber,
  };

  const extras = (input.extraVins ?? [])
    .map(
      (v, idx) =>
        `<li class="related-lot">Similar lot ${idx + 1} ${input.year} ${input.make} ${input.model} VIN ${v}</li>`,
    )
    .join("\n");

  const jsonLdScript = input.omitJsonLd
    ? ""
    : `<script type="application/ld+json">${JSON.stringify(vehicleLd)}</script>`;

  return `<!doctype html>
<html>
<head>
  <title>Lot 1-${input.lot} ${input.year} ${input.make} ${input.model}</title>
  <meta name="description" content="Copart lot ${input.lot} VIN ${input.vin}">
  ${jsonLdScript}
  ${padding}
</head>
<body>
<article>
  <h1>Lot #1-${input.lot}</h1>
  <dl class="lot-detail">
    <dt>VIN</dt><dd>${input.vin}</dd>
    <dt>Year</dt><dd>${input.year}</dd>
    <dt>Make</dt><dd>${input.make}</dd>
    <dt>Model</dt><dd>${input.model}</dd>
  </dl>
</article>
<section class="related-lots">
  ${padding}
  <ul>${extras}</ul>
</section>
</body>
</html>`;
}

describe("Al's Auto Salvage yard metadata and URL builders", () => {
  test("declares exact yard metadata, static roster, vin-only identity, and proxy transport", () => {
    expect(ALSAUTO_SOURCE.source).toBe("alsauto");
    expect(ALSAUTO_SOURCE.identityMode).toBe("vin-only");
    expect(ALSAUTO_SOURCE.site.transport).toBe("proxy");
    expect(ALSAUTO_SOURCE.yards.kind).toBe("static");

    if (ALSAUTO_SOURCE.yards.kind !== "static") throw new Error("Expected static roster.");

    expect(ALSAUTO_SOURCE.yards.yards).toHaveLength(1);
    expect(ALSAUTO_SOURCE.yards.yards[0]).toMatchObject({
      code: "franklin",
      name: "Al's Auto Salvage",
      operator: "Al's Auto Salvage",
      address: "10942 S 124th Street",
      city: "Franklin",
      state: "WI",
      stateName: "Wisconsin",
      postalCode: "53132",
      lat: 42.854344204484,
      lng: -88.069801192946,
      phone: "414-425-1890",
      email: "alsautosales@gmail.com",
      websiteUrl: ALSAUTO_CATALOG_URL,
      service: { kind: "full_service" },
      initialMinimumCount: ALSAUTO_MINIMUM_INVENTORY_COUNT,
    });

    expect(ALSAUTO_YARD_DEFINITION.initialMinimumCount).toBe(231);
  });

  test("builds listing and bid.cars URLs and rejects out-of-range values", () => {
    expect(alsautoListingUrl(1)).toBe("https://www.alsautosalvagewi.com/latest-inventory");
    expect(alsautoListingUrl(2)).toBe("https://www.alsautosalvagewi.com/latest-inventory?page=2");
    expect(() => alsautoListingUrl(0)).toThrow(/outside the 1-/u);
    expect(() => alsautoListingUrl(61)).toThrow(/outside the 1-/u);

    expect(bidCarsLotUrl("73195266")).toBe("https://bid.cars/en/lot/1-73195266");
    expect(() => bidCarsLotUrl("1234")).toThrow(/8-digit/u);
    expect(() => bidCarsLotUrl("abcdefgh")).toThrow(/8-digit/u);
  });

  test("locks down Copart photo URL host, path, and extension", () => {
    expect(
      alsautoPhotoUrl(
        "https://cs.copart.com/v1/AUTH_svc.pdoc00001/ids-c-prod-lpp/1026/5d88d815ffdd43a29bd2f0bcf574f1fe_ful.jpg",
      ),
    ).toBe(
      "https://cs.copart.com/v1/AUTH_svc.pdoc00001/ids-c-prod-lpp/1026/5d88d815ffdd43a29bd2f0bcf574f1fe_ful.jpg",
    );
    expect(
      alsautoPhotoUrl(
        "https://cs.copart.com/v1/AUTH_svc.pdoc00001/lpp/1026/abcdef_thb.jpg?v=5#frag",
      ),
    ).toBe("https://cs.copart.com/v1/AUTH_svc.pdoc00001/lpp/1026/abcdef_thb.jpg");
    expect(alsautoPhotoUrl("http://cs.copart.com/v1/AUTH_x/a.jpg")).toBeNull();
    expect(alsautoPhotoUrl("https://evil.example/v1/AUTH_x/a.jpg")).toBeNull();
    expect(alsautoPhotoUrl("https://cs.copart.com/v1/AUTH_x/a.php")).toBeNull();
    expect(alsautoPhotoUrl(null)).toBeNull();
    expect(alsautoPhotoUrl("")).toBeNull();
  });
});

describe("Al's listing parser", () => {
  test("parses inventory-card year, make, model, lot, acquired date, photo, and details URL", () => {
    const html = listingPageHtml(
      [
        {
          lot: "73195266",
          year: 2023,
          make: "CHEVROLET",
          model: "TRAILBLAZER LT",
          acquired: "Dec 21, 2026",
        },
        {
          lot: "64812296",
          year: 2011,
          make: "TOYOTA",
          model: "CAMRY HYBRID",
          acquired: "Dec 21, 2026",
        },
      ],
      1,
      true,
    );

    const parsed = parseAlsautoListing(html, 1);

    expect(parsed.hasNext).toBe(true);
    expect(parsed.cards).toHaveLength(2);
    expect(parsed.cards[0]).toMatchObject({
      lot: "73195266",
      year: 2023,
      rawMake: "CHEVROLET",
      canonicalMake: "Chevrolet",
      model: "TRAILBLAZER LT",
      acquired: "2026-12-21",
      imageUrl: "https://cs.copart.com/v1/AUTH_svc.pdoc00001/ids-c-prod-lpp/1026/73195266_ful.jpg",
      detailsUrl: "https://www.alsautosalvagewi.com/latest-inventory/vehicle/2000073195",
    });
    expect(parsed.cards[1]).toMatchObject({
      lot: "64812296",
      year: 2011,
      rawMake: "TOYOTA",
      canonicalMake: "Toyota",
      model: "CAMRY HYBRID",
    });
  });

  test("marks final page when pagination lacks a Next link to page N+1", () => {
    const html = listingPageHtml(
      [{ lot: "77529506", year: 2006, make: "PONTIAC", model: "G6 SE" }],
      3,
      false,
    );

    const parsed = parseAlsautoListing(html, 3);

    expect(parsed.hasNext).toBe(false);
    expect(parsed.cards).toHaveLength(1);
  });

  test("fails closed on truncated HTML, missing card grid, or missing card fields", () => {
    const good = listingPageHtml(
      [{ lot: "11111111", year: 2020, make: "FORD", model: "FOCUS SE" }],
      1,
      false,
    );

    expect(() => parseAlsautoListing(good.slice(0, 200), 1)).toThrow(/truncated/iu);
    expect(() => parseAlsautoListing("<html><body></body></html>", 1)).toThrow(
      /inventory-card-grid/iu,
    );
    expect(() =>
      parseAlsautoListing(`<html><body><div class="inventory-card-grid"></div></body></html>`, 1),
    ).toThrow(/zero inventory cards/iu);

    const missingLot = `<html><body><div class="inventory-card-grid">
      <article class="inventory-card">
        <div class="inventory-card-content"><h3>2020 FORD FOCUS SE</h3></div>
      </article>
    </div></body></html>`;

    expect(() => parseAlsautoListing(missingLot, 1)).toThrow(/Lot # or valid YMM/iu);

    const badYmm = `<html><body><div class="inventory-card-grid">
      <article class="inventory-card">
        <div class="inventory-card-content">
          <h3>No year model text</h3>
          <div class="inventory-card-meta">Lot #11111111</div>
        </div>
      </article>
    </div></body></html>`;

    expect(() => parseAlsautoListing(badYmm, 1)).toThrow(/Lot # or valid YMM/iu);
  });
});

describe("bid.cars VIN resolver", () => {
  test("accepts the primary lot's VIN from the schema.org Vehicle JSON-LD block", () => {
    const html = bidCarsHtml({
      lot: "73195266",
      year: 2023,
      make: "CHEVROLET",
      model: "TRAILBLAZER LT",
      vin: "KL79MRSL8PB217234",
    });

    const result = resolveBidCarsVin(html, "73195266", 2023, "Chevrolet", "TRAILBLAZER LT");

    expect(result.kind).toBe("accepted");
    expect(result.vin).toBe("KL79MRSL8PB217234");
  });

  test("rejects when the JSON-LD VIN fails the check-digit", () => {
    const html = bidCarsHtml({
      lot: "73195266",
      year: 2023,
      make: "CHEVROLET",
      model: "TRAILBLAZER LT",
      // Deliberately wrong check-digit: last VIN character replaced with X.
      vin: "KL79MRSL8PB21723X",
    });

    const result = resolveBidCarsVin(html, "73195266", 2023, "Chevrolet", "TRAILBLAZER LT");

    expect(result.kind).toBe("rejected");
  });

  test("rejects when the JSON-LD YMM does not match the listing card", () => {
    const html = bidCarsHtml({
      lot: "73195266",
      year: 1999,
      make: "HONDA",
      model: "ACCORD",
      vin: "KL79MRSL8PB217234",
    });

    const result = resolveBidCarsVin(html, "73195266", 2023, "Chevrolet", "TRAILBLAZER LT");

    expect(result.kind).toBe("rejected");
  });

  test("rejects when the JSON-LD url points to a different Copart lot", () => {
    const html = bidCarsHtml({
      lot: "73195266",
      year: 2023,
      make: "CHEVROLET",
      model: "TRAILBLAZER LT",
      vin: "KL79MRSL8PB217234",
      jsonLdOverrides: {
        url: "https://bid.cars/en/lot/1-99999999/2023-Chevrolet-Trailblazer-KL79MRSL8PB217234",
      },
    });

    const result = resolveBidCarsVin(html, "73195266", 2023, "Chevrolet", "TRAILBLAZER LT");

    expect(result.kind).toBe("rejected");
  });

  test("rejects when the body has no schema.org Vehicle JSON-LD block", () => {
    const html = bidCarsHtml({
      lot: "73195266",
      year: 2023,
      make: "CHEVROLET",
      model: "TRAILBLAZER LT",
      vin: "KL79MRSL8PB217234",
      omitJsonLd: true,
    });

    const result = resolveBidCarsVin(html, "73195266", 2023, "Chevrolet", "TRAILBLAZER LT");

    expect(result.kind).toBe("rejected");
    expect(result.reason).toMatch(/JSON-LD/iu);
  });

  test("rejects when the body is too small to hold a lot listing", () => {
    const result = resolveBidCarsVin(
      "<html><body>tiny</body></html>",
      "73195266",
      2023,
      "Chevrolet",
      "TRAILBLAZER LT",
    );

    expect(result.kind).toBe("rejected");
    expect(result.reason).toMatch(/too small/iu);
  });

  test("ignores competing same-make 'similar lots' VINs scattered across the page body", () => {
    // Mirrors real bid.cars pages: the primary VIN lives in a single Vehicle
    // JSON-LD block, while five same-make related lots and recently-viewed
    // cards also sprinkle check-digit valid VINs with matching YMM across
    // the body (including near the lot number itself).
    const PRIMARY_VIN = "KL79MRSL8PB217234";

    const SIMILAR_VINS = [
      "KL79MPS29NB119273",
      "KL79MPSL7PB142451",
      "KL79MTSL1PB064273",
      "KL79MNSLXPB195665",
    ];

    const similarCards = SIMILAR_VINS.map(
      (v, i) => `
      <article class="related-lot-card">
        <a href="https://bid.cars/en/lot/1-${80000000 + i}/2023-Chevrolet-Trailblazer-${v}">
          <h3>2023 Chevrolet Trailblazer LT</h3>
          <dl><dt>VIN</dt><dd>${v}</dd></dl>
          <p>Similar to lot 73195266</p>
        </a>
      </article>`,
    ).join("\n");

    const html = `<!doctype html>
<html lang="en">
<head>
  <title>2023 Chevrolet Trailblazer, LT | ${PRIMARY_VIN} | Bid History | BidCars</title>
  <meta property="og:url" content="https://bid.cars/en/lot/1-73195266/2023-Chevrolet-Trailblazer-${PRIMARY_VIN}">
  <link rel="canonical" href="https://bid.cars/en/lot/1-73195266/2023-Chevrolet-Trailblazer-${PRIMARY_VIN}">
  <script type="application/ld+json">
  {
    "@context": "https://schema.org",
    "@type": "WebSite",
    "url": "https://bid.cars"
  }
  </script>
  <script type="application/ld+json">
  {
    "@context": "https://schema.org",
    "@type": "Vehicle",
    "url": "https://bid.cars/en/lot/1-73195266/2023-Chevrolet-Trailblazer-${PRIMARY_VIN}",
    "name": "2023 Chevrolet Trailblazer, LT | ${PRIMARY_VIN} | Bid History | BidCars",
    "description": "2023 Chevrolet Trailblazer, LT VIN: ${PRIMARY_VIN} Lot: 1-73195266",
    "manufacturer": "Chevrolet",
    "model": "Trailblazer",
    "vehicleIdentificationNumber": "${PRIMARY_VIN}"
  }
  </script>
</head>
<body>
<article class="lot-detail">
  <h1>2023 Chevrolet Trailblazer, LT - Lot 1-73195266</h1>
  <p>VIN: ${PRIMARY_VIN}</p>
</article>
<section class="similar-lots">
  <h2>Similar vehicles near lot 73195266</h2>
  ${similarCards}
</section>
${"y".repeat(5_000)}
</body>
</html>`;

    const result = resolveBidCarsVin(html, "73195266", 2023, "Chevrolet", "TRAILBLAZER LT");

    expect(result.kind).toBe("accepted");
    expect(result.vin).toBe(PRIMARY_VIN);

    for (const stray of SIMILAR_VINS) {
      expect(result.vin).not.toBe(stray);
    }
  });
});

const TOYOTA_CAMRY_VIN = "4T1BB3EK5BU134492";
const HONDA_ACCORD_VIN = "1HGCM563X7A180660";
const CHEVY_TRAILBLAZER_VIN = "KL79MRSL8PB217234";

function priorVehicle(input: {
  readonly vin: string;
  readonly year: number;
  readonly make: string;
  readonly model: string;
  readonly lot: string;
}): CensusVehicle {
  return {
    source: "alsauto",
    vin: input.vin,
    year: input.year,
    make: input.make,
    model: input.model,
    sourceMake: input.make,
    sourceModel: input.model,
    color: null,
    stockNumber: input.lot,
    imageUrl: null,
    availableDate: "2026-11-01",
    locationCode: YARD_CODE,
    locationName: ALSAUTO_YARD_DEFINITION.name,
    locationCity: ALSAUTO_YARD_DEFINITION.city,
    state: ALSAUTO_YARD_DEFINITION.stateName,
    stateAbbr: ALSAUTO_YARD_DEFINITION.state,
    lat: ALSAUTO_YARD_DEFINITION.lat ?? 42.85,
    lng: ALSAUTO_YARD_DEFINITION.lng ?? -88.07,
    section: null,
    row: null,
    space: null,
    detailsUrl: null,
    partsUrl: null,
    pricesUrl: null,
    engine: null,
    trim: null,
    transmission: null,
  };
}

function priorRunSnapshot(vehicles: readonly CensusVehicle[]): PriorRunSnapshot {
  return {
    priorCountsByYard: new Map([[YARD_CODE, vehicles.length]]),
    priorVehiclesByYard: new Map([[YARD_CODE, vehicles]]),
  };
}

describe("indexAlsautoPriorRun", () => {
  test("indexes 8-digit Copart lots with valid 17-char check-digit VINs only", () => {
    const vehicles = [
      priorVehicle({
        vin: CHEVY_TRAILBLAZER_VIN,
        year: 2023,
        make: "Chevrolet",
        model: "Trailblazer LT",
        lot: "73195266",
      }),
      // Non-8-digit stock skipped.
      priorVehicle({
        vin: TOYOTA_CAMRY_VIN,
        year: 2011,
        make: "Toyota",
        model: "Camry Hybrid",
        lot: "SHORT1",
      }),
      // Invalid VIN skipped.
      priorVehicle({
        vin: "KL79MRSL8PB21723X",
        year: 2023,
        make: "Chevrolet",
        model: "Trailblazer LT",
        lot: "99999999",
      }),
    ];

    const index = indexAlsautoPriorRun(priorRunSnapshot(vehicles));

    expect([...index.keys()]).toEqual(["73195266"]);
    expect(index.get("73195266")).toEqual({
      vin: CHEVY_TRAILBLAZER_VIN,
      year: 2023,
      canonicalMake: "Chevrolet",
    });
  });

  test("returns an empty index when priorRun lacks vehicles for Franklin", () => {
    expect(indexAlsautoPriorRun(undefined).size).toBe(0);
    expect(
      indexAlsautoPriorRun({
        priorCountsByYard: new Map(),
      }).size,
    ).toBe(0);
  });
});

function listingPageEntry(page: number, html: string): RecordedPageEntry {
  const url = alsautoListingUrl(page);

  return {
    envelope: {
      version: 1,
      source: "alsauto",
      day: DAY,
      runId: "alsauto-unit",
      request: { method: "GET", url, requestBody: null },
      response: {
        status: 200,
        finalUrl: url,
        headers: { "content-type": "text/html; charset=utf-8" },
      },
    },
    bodyText: html,
  };
}

function bidCarsEntry(lot: string, html: string): RecordedPageEntry {
  const url = bidCarsLotUrl(lot);

  return {
    envelope: {
      version: 1,
      source: "alsauto",
      day: DAY,
      runId: "alsauto-unit",
      request: { method: "GET", url, requestBody: null },
      response: {
        status: 200,
        finalUrl: url,
        headers: { "content-type": "text/html; charset=utf-8" },
      },
    },
    bodyText: html,
  };
}

function buildRecording(pages: readonly RecordedPageEntry[]): RecordedRun {
  return { source: "alsauto", day: DAY, runId: "alsauto-unit", pages };
}

const CARD_TRAILBLAZER: SyntheticCard = {
  lot: "73195266",
  year: 2023,
  make: "CHEVROLET",
  model: "TRAILBLAZER LT",
  acquired: "Dec 21, 2026",
};

const CARD_CAMRY: SyntheticCard = {
  lot: "64812296",
  year: 2011,
  make: "TOYOTA",
  model: "CAMRY HYBRID",
  acquired: "Dec 21, 2026",
};

const CARD_ACCORD: SyntheticCard = {
  lot: "79541166",
  year: 2007,
  make: "HONDA",
  model: "ACCORD SE",
  acquired: "Dec 21, 2026",
};

describe("Al's engine run replay", () => {
  test("cold run resolves every card via bid.cars when priorRun is empty", async () => {
    const page1 = listingPageHtml([CARD_TRAILBLAZER, CARD_CAMRY, CARD_ACCORD], 1, false);

    const recording = buildRecording([
      listingPageEntry(1, page1),
      bidCarsEntry(
        "73195266",
        bidCarsHtml({
          lot: "73195266",
          year: 2023,
          make: "CHEVROLET",
          model: "TRAILBLAZER LT",
          vin: CHEVY_TRAILBLAZER_VIN,
        }),
      ),
      bidCarsEntry(
        "64812296",
        bidCarsHtml({
          lot: "64812296",
          year: 2011,
          make: "TOYOTA",
          model: "CAMRY HYBRID",
          vin: TOYOTA_CAMRY_VIN,
        }),
      ),
      bidCarsEntry(
        "79541166",
        bidCarsHtml({
          lot: "79541166",
          year: 2007,
          make: "HONDA",
          model: "ACCORD SE",
          vin: HONDA_ACCORD_VIN,
        }),
      ),
    ]);

    const result = await Effect.runPromise(
      replayRecordedRun({
        definition: {
          ...ALSAUTO_SOURCE,
          yards: {
            kind: "static",
            yards:
              ALSAUTO_SOURCE.yards.kind === "static"
                ? ALSAUTO_SOURCE.yards.yards.map((y) => ({ ...y, initialMinimumCount: 1 }))
                : [],
          },
        },
        recording,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);
    expect(result.requestsServed).toBe(4);

    const vins = new Set(result.vehicles.map((v) => v.vehicle.vin));
    expect(vins).toEqual(new Set([CHEVY_TRAILBLAZER_VIN, TOYOTA_CAMRY_VIN, HONDA_ACCORD_VIN]));

    const trailblazer = result.vehicles.find((v) => v.vehicle.vin === CHEVY_TRAILBLAZER_VIN);
    expect(trailblazer?.vehicle).toMatchObject({
      source: "alsauto",
      stockNumber: "73195266",
      year: 2023,
      make: "Chevrolet",
      model: "TRAILBLAZER LT",
      availableDate: "2026-12-21",
      locationCode: YARD_CODE,
    });
  });

  test("warm run with priorRun matching all lots reuses VINs and makes zero bid.cars requests", async () => {
    const page1 = listingPageHtml([CARD_TRAILBLAZER, CARD_CAMRY, CARD_ACCORD], 1, false);

    const recording = buildRecording([listingPageEntry(1, page1)]);

    const prior = priorRunSnapshot([
      priorVehicle({
        vin: CHEVY_TRAILBLAZER_VIN,
        year: 2023,
        make: "Chevrolet",
        model: "Trailblazer LT",
        lot: "73195266",
      }),
      priorVehicle({
        vin: TOYOTA_CAMRY_VIN,
        year: 2011,
        make: "Toyota",
        model: "Camry Hybrid",
        lot: "64812296",
      }),
      priorVehicle({
        vin: HONDA_ACCORD_VIN,
        year: 2007,
        make: "Honda",
        model: "Accord SE",
        lot: "79541166",
      }),
    ]);

    const result = await Effect.runPromise(
      replayRecordedRun({
        definition: {
          ...ALSAUTO_SOURCE,
          yards: {
            kind: "static",
            yards:
              ALSAUTO_SOURCE.yards.kind === "static"
                ? ALSAUTO_SOURCE.yards.yards.map((y) => ({ ...y, initialMinimumCount: 1 }))
                : [],
          },
        },
        recording,
        priorState: prior,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);
    // Only the single listing page is served; priorRun carries the VINs forward.
    expect(result.requestsServed).toBe(1);
    expect(new Set(result.vehicles.map((v) => v.vehicle.vin))).toEqual(
      new Set([CHEVY_TRAILBLAZER_VIN, TOYOTA_CAMRY_VIN, HONDA_ACCORD_VIN]),
    );
  });

  test("stale priorRun with a reused Copart lot for a different year/make triggers a fresh bid.cars lookup", async () => {
    const page1 = listingPageHtml([CARD_TRAILBLAZER], 1, false);

    const recording = buildRecording([
      listingPageEntry(1, page1),
      bidCarsEntry(
        "73195266",
        bidCarsHtml({
          lot: "73195266",
          year: 2023,
          make: "CHEVROLET",
          model: "TRAILBLAZER LT",
          vin: CHEVY_TRAILBLAZER_VIN,
        }),
      ),
    ]);

    const stalePrior = priorRunSnapshot([
      // Prior run had the same lot bound to a very different car.
      priorVehicle({
        vin: HONDA_ACCORD_VIN,
        year: 2007,
        make: "Honda",
        model: "Accord SE",
        lot: "73195266",
      }),
    ]);

    const result = await Effect.runPromise(
      replayRecordedRun({
        definition: {
          ...ALSAUTO_SOURCE,
          yards: {
            kind: "static",
            yards:
              ALSAUTO_SOURCE.yards.kind === "static"
                ? ALSAUTO_SOURCE.yards.yards.map((y) => ({ ...y, initialMinimumCount: 1 }))
                : [],
          },
        },
        recording,
        priorState: stalePrior,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);
    // Listing page + one bid.cars fetch: stale VIN was NOT reused.
    expect(result.requestsServed).toBe(2);
    const live = result.vehicles.map((v) => v.vehicle);
    expect(live).toHaveLength(1);
    expect(live[0]?.vin).toBe(CHEVY_TRAILBLAZER_VIN);
    expect(live[0]?.year).toBe(2023);
  });

  test("skips duplicate lot on a later listing page so pending never orphans a dead entry", async () => {
    const page1 = listingPageHtml([CARD_TRAILBLAZER, CARD_CAMRY], 1, true);
    // Page 2 repeats the Trailblazer card (observed in prod when a lot sits
    // at the top of two consecutive polling windows). The engine must not
    // re-queue it or carry a leftover pending entry past the run.
    const page2 = listingPageHtml([CARD_TRAILBLAZER, CARD_ACCORD], 2, false);

    const recording = buildRecording([
      listingPageEntry(1, page1),
      listingPageEntry(2, page2),
      bidCarsEntry(
        "73195266",
        bidCarsHtml({
          lot: "73195266",
          year: 2023,
          make: "CHEVROLET",
          model: "TRAILBLAZER LT",
          vin: CHEVY_TRAILBLAZER_VIN,
        }),
      ),
      bidCarsEntry(
        "64812296",
        bidCarsHtml({
          lot: "64812296",
          year: 2011,
          make: "TOYOTA",
          model: "CAMRY HYBRID",
          vin: TOYOTA_CAMRY_VIN,
        }),
      ),
      bidCarsEntry(
        "79541166",
        bidCarsHtml({
          lot: "79541166",
          year: 2007,
          make: "HONDA",
          model: "ACCORD SE",
          vin: HONDA_ACCORD_VIN,
        }),
      ),
    ]);

    const result = await Effect.runPromise(
      replayRecordedRun({
        definition: {
          ...ALSAUTO_SOURCE,
          yards: {
            kind: "static",
            yards:
              ALSAUTO_SOURCE.yards.kind === "static"
                ? ALSAUTO_SOURCE.yards.yards.map((y) => ({ ...y, initialMinimumCount: 1 }))
                : [],
          },
        },
        recording,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);
    // Two listing pages + exactly three bid.cars enrichments (no duplicate for Trailblazer).
    expect(result.requestsServed).toBe(5);
    expect(new Set(result.vehicles.map((v) => v.vehicle.vin))).toEqual(
      new Set([CHEVY_TRAILBLAZER_VIN, TOYOTA_CAMRY_VIN, HONDA_ACCORD_VIN]),
    );
    expect(result.vehicles).toHaveLength(3);
  });

  test("paginates through consecutive listing pages while mixing priorRun reuse and fresh lookups", async () => {
    const page1 = listingPageHtml([CARD_TRAILBLAZER, CARD_CAMRY], 1, true);
    const page2 = listingPageHtml([CARD_ACCORD], 2, false);

    const recording = buildRecording([
      listingPageEntry(1, page1),
      listingPageEntry(2, page2),
      // Only Trailblazer missing from priorRun -> single fresh bid.cars fetch.
      bidCarsEntry(
        "73195266",
        bidCarsHtml({
          lot: "73195266",
          year: 2023,
          make: "CHEVROLET",
          model: "TRAILBLAZER LT",
          vin: CHEVY_TRAILBLAZER_VIN,
        }),
      ),
    ]);

    const partialPrior = priorRunSnapshot([
      priorVehicle({
        vin: TOYOTA_CAMRY_VIN,
        year: 2011,
        make: "Toyota",
        model: "Camry Hybrid",
        lot: "64812296",
      }),
      priorVehicle({
        vin: HONDA_ACCORD_VIN,
        year: 2007,
        make: "Honda",
        model: "Accord SE",
        lot: "79541166",
      }),
    ]);

    const result = await Effect.runPromise(
      replayRecordedRun({
        definition: {
          ...ALSAUTO_SOURCE,
          yards: {
            kind: "static",
            yards:
              ALSAUTO_SOURCE.yards.kind === "static"
                ? ALSAUTO_SOURCE.yards.yards.map((y) => ({ ...y, initialMinimumCount: 1 }))
                : [],
          },
        },
        recording,
        priorState: partialPrior,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(result.finalOutcome)).toBe(true);
    expect(result.requestsServed).toBe(3);
    expect(new Set(result.vehicles.map((v) => v.vehicle.vin))).toEqual(
      new Set([CHEVY_TRAILBLAZER_VIN, TOYOTA_CAMRY_VIN, HONDA_ACCORD_VIN]),
    );
  });
});
