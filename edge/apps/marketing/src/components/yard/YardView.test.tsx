import { describe, expect, test } from "bun:test";
import { VehicleKey } from "@junkyard-index/inventory/vehicle-key";
import { VehicleName } from "@junkyard-index/inventory/vehicle-name";
import { YardContext } from "@junkyard-index/inventory/yard-context";
import { YardDetailRoute } from "@junkyard-index/inventory/yard-detail-route";
import type { YardListingRow } from "@junkyard-index/inventory/yard-listing";
import { YardPage } from "@junkyard-index/inventory/yard-page";
import { renderYardView, type LocalYardBounty } from "./YardView.tsx";

const now = Date.UTC(2026, 11, 20, 12, 0, 0);
const yesterday = now - 86_400_000;
const fourDaysAgo = now - 4 * 86_400_000;
const lastMonth = now - 30 * 86_400_000;

function makeYardDocument(options?: {
  readonly publishedAt?: number;
  readonly makes?: readonly string[];
  readonly routeSuffix?: string;
}) {
  const publishedAt = options?.publishedAt ?? yesterday;
  const makeNames = options?.makes ?? ["Subaru"];

  const rows: (typeof YardListingRow.Type)[] = makeNames.flatMap((make, index) => [
    {
      vin: `4S4WX85C3644${String(index + 1).padStart(5, "0")}`,
      year: 2014,
      make,
      model: "Model" + String(index + 1),
      source_model: "Model" + String(index + 1),
      trim: "SE",
      engine: "2.0L I4",
      color: "Silver",
      stock_number: String(100 + index),
      section: null,
      row: String(700 + index),
      space: null,
      image_url: index === 0 ? "https://cdn.example.test/donor-1.jpg" : null,
      details_url: "https://yard.example.test/vehicle/" + String(index + 1),
      available_date: "2026-12-19",
      observed_arrival_at: null,
      first_seen_at: lastMonth,
      missing_since_at: null,
    },
  ]);

  const contexts = YardContext.contexts(
    [
      {
        source: "picknpullsa",
        code: "san-antonio",
        name: "PICK-n-PULL San Antonio",
        city: "San Antonio",
        state: "TX",
        lat: 29.31,
        lng: -98.58,
        count: rows.length,
        metadata: null,
        inventoryUrl: null,
        publishedAt,
        departedAt: null,
        check: { at: publishedAt, lastArrivalAt: publishedAt },
      },
    ],
    {
      capturedAt: now,
      publications: [{ source: "picknpullsa", publishedAt }],
      ownerHidden: [],
    },
  );

  const context = contexts[0];

  if (!context) throw new Error("Expected a yard context");

  const route = YardDetailRoute.parse(context.yard.path.href + (options?.routeSuffix ?? ""));

  if (!route) throw new Error("Expected a yard route");

  const taxonomy = makeNames.map((name) => {
    const key = VehicleName.makeKey(name);

    if (key === null) throw new Error("Expected make key for " + name);

    return {
      key,
      name,
      slug: name.toLowerCase().replaceAll(" ", "-"),
      models: [],
    };
  });

  const doc = YardPage.document(context, route, taxonomy, rows, now, "https://junkyardindex.com");

  if (!doc) throw new Error("Expected a yard document");

  return doc;
}

const yardHtml = (...input: Parameters<typeof renderYardView>) => renderYardView(...input).html;

function bountiesStripHtml(html: string): string {
  return html.match(/<aside aria-labelledby="yard-bounties-title"[\s\S]*?<\/aside>/u)?.[0] ?? "";
}

describe("YardView local bounties strip", () => {
  test("with 1 request renders net puller payout, shipping, neutral heading, and no expand row", () => {
    const doc = makeYardDocument();

    const bounties: readonly LocalYardBounty[] = [
      {
        id: "a527b213-5fd6-4e98-85c5-ccc5e72081ca",
        partName: "Oil pump plate and gears",
        yearMin: 2006,
        yearMax: 2006,
        make: "Subaru",
        model: "B9 Tribeca",
        bountyCents: 10000,
        platformFeeCents: 1500,
        pullerPayoutCents: 8500,
        shippingCents: 3500,
        matchKind: "on_lot",
        matchingVehiclesCount: 2,
        distanceMiles: 12,
      },
    ];

    const stripHtml = bountiesStripHtml(yardHtml(doc, bounties));

    expect(stripHtml).toContain("Parts requests near this yard");
    expect(stripHtml).toContain("Become a puller");
    expect(stripHtml).toContain("Puller gets $85");
    expect(stripHtml).toContain(" · +$35 shipping");
    expect(stripHtml).toContain("2 matching cars on this lot");
    expect(stripHtml).toContain("Claim this pull");
    expect(stripHtml).not.toContain("$100");
    expect(stripHtml).not.toContain("<details");
    expect(stripHtml).not.toContain("more parts request");
    expect(stripHtml).not.toContain("See all parts requests");
  });

  test("with 2 requests shows the first in full and tucks the second into a native details disclosure", () => {
    const doc = makeYardDocument();

    const bounties: readonly LocalYardBounty[] = [
      {
        id: "bounty-first",
        partName: "Oil pump plate and gears",
        yearMin: 2006,
        yearMax: 2006,
        make: "Subaru",
        model: "B9 Tribeca",
        bountyCents: 10000,
        platformFeeCents: 1500,
        pullerPayoutCents: 8500,
        shippingCents: 3500,
        matchKind: "on_lot",
        matchingVehiclesCount: 2,
        distanceMiles: 12,
      },
      {
        id: "bounty-second",
        partName: "Front bumper cover",
        yearMin: 2012,
        yearMax: 2015,
        make: "Honda",
        model: "Civic",
        bountyCents: 8000,
        platformFeeCents: 1200,
        pullerPayoutCents: 6800,
        shippingCents: 2500,
        matchKind: "nearby",
        matchingVehiclesCount: 0,
        distanceMiles: 14,
      },
    ];

    const stripHtml = bountiesStripHtml(yardHtml(doc, bounties));
    const [beforeDetails = "", insideDetails = ""] = stripHtml.split("<details");

    expect(beforeDetails).toContain("Oil pump plate and gears");
    expect(beforeDetails).toContain("/bounties?bounty=bounty-first");
    expect(beforeDetails).not.toContain("Front bumper cover");

    expect(insideDetails).toContain("1 more parts request, $68");
    expect(insideDetails).not.toContain("$80");
    expect(insideDetails).toContain("Front bumper cover");
    expect(insideDetails).toContain("/bounties?bounty=bounty-second");
    expect(insideDetails).toContain('href="/bounties"');
    expect(insideDetails).toContain("See all parts requests");
  });

  test("with 3 or more requests shows the first in full, summarizes remaining max net payout, and preserves order inside details", () => {
    const doc = makeYardDocument();

    const threeBounties: readonly LocalYardBounty[] = [
      {
        id: "bounty-1",
        partName: "Oil pump plate and gears",
        yearMin: 2006,
        yearMax: 2006,
        make: "Subaru",
        model: "B9 Tribeca",
        bountyCents: 12000,
        platformFeeCents: 1800,
        pullerPayoutCents: 10200,
        shippingCents: 3500,
        matchKind: "on_lot",
        matchingVehiclesCount: 2,
        distanceMiles: 12,
      },
      {
        id: "bounty-2",
        partName: "Alternator bracket",
        yearMin: 2008,
        yearMax: 2011,
        make: "Ford",
        model: "Focus",
        bountyCents: 6000,
        platformFeeCents: 900,
        pullerPayoutCents: 5100,
        shippingCents: 1500,
        matchKind: "nearby",
        matchingVehiclesCount: 0,
        distanceMiles: 18,
      },
      {
        id: "bounty-3",
        partName: "Front bumper cover",
        yearMin: 2012,
        yearMax: 2015,
        make: "Honda",
        model: "Civic",
        bountyCents: 10000,
        platformFeeCents: 1500,
        pullerPayoutCents: 8500,
        shippingCents: 4000,
        matchKind: "nearby",
        matchingVehiclesCount: 0,
        distanceMiles: 14,
      },
    ];

    const strip3 = bountiesStripHtml(yardHtml(doc, threeBounties));
    const [before3 = "", inside3 = ""] = strip3.split("<details");

    expect(before3).toContain("Oil pump plate and gears");
    expect(before3).toContain("Puller gets $102");
    expect(before3).not.toContain("Alternator bracket");
    expect(before3).not.toContain("Front bumper cover");

    expect(inside3).toContain("2 more parts requests, up to $85");
    expect(inside3).not.toContain("$100");
    expect(inside3.indexOf("Alternator bracket")).toBeGreaterThan(-1);
    expect(inside3.indexOf("Front bumper cover")).toBeGreaterThan(
      inside3.indexOf("Alternator bracket"),
    );
    expect(inside3).toContain('href="/bounties"');
    expect(inside3).toContain("See all parts requests");

    const fourBounties: readonly LocalYardBounty[] = [
      ...threeBounties,
      {
        id: "bounty-4",
        partName: "Instrument cluster",
        yearMin: 2010,
        yearMax: 2014,
        make: "Toyota",
        model: "Camry",
        bountyCents: 14118,
        platformFeeCents: 2118,
        pullerPayoutCents: 12000,
        shippingCents: 2000,
        matchKind: "nearby",
        matchingVehiclesCount: 0,
        distanceMiles: 9,
      },
    ];

    const strip4 = bountiesStripHtml(yardHtml(doc, fourBounties));

    expect(strip4).toContain("3 more parts requests, up to $120");
    expect(strip4).toContain("Instrument cluster");
  });

  test("omits shipping when shippingCents is 0 and falls back to bountyCents during rollout", () => {
    const doc = makeYardDocument();

    const bounties: readonly LocalYardBounty[] = [
      {
        id: "legacy-bounty",
        partName: "Alternator",
        yearMin: 2006,
        yearMax: 2006,
        make: "Subaru",
        model: "B9 Tribeca",
        bountyCents: 10000,
        shippingCents: 0,
        matchKind: "nearby",
        matchingVehiclesCount: 0,
        distanceMiles: 18,
      },
    ];

    const html = yardHtml(doc, bounties);

    expect(html).toContain("Parts requests near this yard");
    expect(html).toContain("Puller gets $100");
    expect(html).toContain("About 18 mi from buyer");
    expect(html).not.toContain("shipping");
  });
});

describe("YardView base-nova layout", () => {
  test("shows stale freshness badge once in header and not repeated per vehicle row", () => {
    const doc = makeYardDocument({
      publishedAt: fourDaysAgo,
      makes: ["Ford", "Honda", "Toyota"],
    });

    const html = yardHtml(doc, []);
    const matches = html.match(/Last checked Dec 16/gu) ?? [];

    expect(matches).toHaveLength(1);
    expect(html).toContain("Last checked Dec 16, so some listings may be gone.");
  });

  test("shows top 8 makes directly and tucks remaining makes into an inline details disclosure with all SEO links", () => {
    const makes = [
      "Ford",
      "Chevrolet",
      "Toyota",
      "Honda",
      "Nissan",
      "Dodge",
      "Jeep",
      "GMC",
      "Hyundai",
      "Kia",
      "Subaru",
      "Mazda",
      "BMW",
      "Audi",
      "Volvo",
      "Lexus",
    ];

    const doc = makeYardDocument({ makes });
    const html = yardHtml(doc, []);

    expect(html).toContain("More makes (+8)");
    expect(html).toContain("<details");

    for (const make of makes) {
      expect(html).toContain(`/make/${make.toLowerCase()}`);
    }
  });

  test("keeps active make visible in main pill bar even when outside top 8", () => {
    const makes = [
      "Ford",
      "Chevrolet",
      "Toyota",
      "Honda",
      "Nissan",
      "Dodge",
      "Jeep",
      "GMC",
      "Hyundai",
      "Kia",
      "Subaru",
      "Mazda",
      "BMW",
      "Audi",
      "Volvo",
    ];

    const doc = makeYardDocument({ makes, routeSuffix: "/make/volvo" });
    const html = yardHtml(doc, []);
    const beforeDetails = html.split("<details")[0] ?? "";

    expect(beforeDetails).toContain("/make/volvo");
    expect(html).toContain("More makes (+6)");
  });

  test("right-aligns contact and alert CTA groups with secondary actions left and primary action right", () => {
    const doc = makeYardDocument({ makes: ["Ford", "Honda"] });
    const html = yardHtml(doc, []);

    const appleIndex = html.indexOf("Apple Maps");
    const directionsIndex = html.indexOf("Directions");
    expect(appleIndex).toBeGreaterThan(-1);
    expect(directionsIndex).toBeGreaterThan(appleIndex);

    const searchIndex = html.indexOf("Search every yard");
    const alertsIndex = html.indexOf("Get arrival alerts");
    expect(searchIndex).toBeGreaterThan(-1);
    expect(alertsIndex).toBeGreaterThan(searchIndex);
    expect(html).toContain("sm:justify-end");
  });

  test("preserves photo data attributes and the Row pill", () => {
    const doc = makeYardDocument({ makes: ["Ford", "Honda"] });
    const html = yardHtml(doc, []);

    expect(html).toContain("data-yard-photo");
    expect(html).toContain('data-original="https://cdn.example.test/donor-1.jpg"');
    expect(html).toContain("Row 700");
  });
});

describe("YardView contextual alert placement", () => {
  test("renders contextual alert card directly without experiment markers or puller contact row", () => {
    const doc = makeYardDocument();
    const html = yardHtml(doc, []);

    expect(html).toContain('data-alert-cta="yard_page"');
    expect(html).toContain("Notify me when a matching car arrives at PICK-n-PULL San Antonio");
    expect(html).toContain("7\u2011day free trial for first\u2011time subscribers.");
    expect(html).not.toContain("$0 today");
    expect(html).not.toContain("data-exp-");
    expect(html).not.toContain("data-puller-");
  });

  test("shows header alert link only when there are more than 5 vehicles so one alert message shows per screen", () => {
    const shortDoc = makeYardDocument();
    const shortHtml = yardHtml(shortDoc, []);
    expect(shortHtml).not.toContain('data-alert-cta="yard_header"');
    expect(shortHtml).toContain('data-alert-cta="yard_page"');

    const longDoc = {
      ...shortDoc,
      page: { ...shortDoc.page, total: 12 },
    };

    const longHtml = yardHtml(longDoc, []);
    expect(longHtml).toContain('data-alert-cta="yard_header"');
    expect(longHtml).toContain('data-alert-cta="yard_page"');

    const dormantDoc = {
      ...longDoc,
      yard: { ...longDoc.yard, dormant: { kind: "emptied" as const, since: "2026-12-19" } },
    };

    expect(yardHtml(dormantDoc, [])).not.toContain('data-alert-cta="yard_header"');
  });

  test("preserves yard and make search filters in arrival alert links while keeping secondary search links guest-friendly", () => {
    const yardDoc = {
      ...makeYardDocument({ makes: ["Ford", "Honda"] }),
      page: { ...makeYardDocument({ makes: ["Ford", "Honda"] }).page, total: 12 },
    };

    const html = yardHtml(yardDoc, []);

    const expectedYardReturn = encodeURIComponent(
      "/subscribe?tier=full&interval=annual&returnTo=" + encodeURIComponent(yardDoc.alertSearchUrl),
    );

    expect(yardDoc.alertSearchUrl).toContain("yards%5B%5D=PICK-n-PULL+San+Antonio");
    expect(yardDoc.alertSearchUrl).toContain("sources%5B%5D=picknpullsa");
    expect(yardDoc.alertSearchUrl).toContain("yardTypes%5B%5D=all");
    expect(yardDoc.alertSearchUrl).not.toContain("arrivalWindow");
    expect(html).toContain(`href="/auth/sign-up?returnTo=${expectedYardReturn}"`);
    expect(html).toContain('href="/search"');
    expect(html).toContain(
      "Get email or Discord alerts when new arrivals hit PICK-n-PULL San Antonio.",
    );
    expect(html).not.toContain("or nearby San Antonio yards");
    expect(html).not.toContain("or any other yard we track");

    const makeContext = makeYardDocument({ makes: ["Ford", "Honda"] });
    const makeRoute = YardDetailRoute.parse(makeContext.yard.path.href + "/make/ford");

    if (!makeRoute) throw new Error("Expected yard make route");

    const makeDoc = YardPage.document(
      makeContext.context,
      makeRoute,
      [{ key: "FORD", name: "Ford", slug: "ford", models: [] }],
      Array.from({ length: 8 }, (_, index) => ({
        vin: `1FA6P8CF5H510000${index}`,
        year: 2015,
        make: "Ford",
        model: `Model${index}`,
        source_model: `Model${index}`,
        trim: "SE",
        engine: null,
        color: "Blue",
        stock_number: `S${index}`,
        section: "A",
        row: "10",
        space: null,
        image_url: null,
        details_url: null,
        available_date: "2026-12-20",
        observed_arrival_at: null,
        first_seen_at: Date.UTC(2026, 11, 19),
        missing_since_at: null,
      })),
      Date.UTC(2026, 11, 20, 12, 0, 0),
      "https://junkyardindex.com",
    );

    if (!makeDoc) throw new Error("Expected make document");

    const makeHtml = yardHtml(makeDoc, []);

    const expectedMakeReturn = encodeURIComponent(
      "/subscribe?tier=full&interval=annual&returnTo=" + encodeURIComponent(makeDoc.alertSearchUrl),
    );

    expect(makeDoc.alertSearchUrl).toContain("q=Ford");
    expect(makeDoc.alertSearchUrl).toContain("yards%5B%5D=PICK-n-PULL+San+Antonio");
    expect(makeDoc.alertSearchUrl).toContain("sources%5B%5D=picknpullsa");
    expect(makeDoc.alertSearchUrl).not.toContain("arrivalWindow");
    expect(makeHtml).toContain(`href="/auth/sign-up?returnTo=${expectedMakeReturn}"`);
    expect(makeHtml).toContain('href="/search?q=Ford"');
  });
});

describe("YardView vehicle photo lightbox triggers", () => {
  test("wraps donor photos in lightbox trigger buttons and opens lightbox from non-linked titles", () => {
    const manualDoc = makeYardDocument({ makes: ["Ford"] });
    const manualHtml = yardHtml(manualDoc, []);

    expect(manualHtml).toContain("data-yard-photo-trigger");
    expect(manualHtml).toContain('aria-label="Inspect photo of 2014 Ford Model1 SE"');
    expect(manualHtml).toContain('data-yard-list-name="PICK-n-PULL San Antonio"');
    expect(manualHtml).toContain('data-yard-list-place="San Antonio, TX"');
    expect(manualHtml).toContain("data-yard-photo-open");
    expect(manualHtml).not.toContain("data-yard-listing");

    const deepLinkedDoc = {
      ...manualDoc,
      yard: { ...manualDoc.yard, source: "pyp" as const },
    };

    const deepHtml = yardHtml(deepLinkedDoc, []);
    expect(deepHtml).toContain("data-yard-photo-trigger");
    expect(deepHtml).toContain("data-yard-listing");
    expect(deepHtml).not.toContain("data-yard-photo-open");
  });
});

test("rows without a photo are drawn, and rows with one say what to draw if it fails", () => {
  const doc = makeYardDocument();
  const [first] = doc.page.vehicles;

  if (!first) throw new Error("Expected a vehicle");
  const second = { ...first, id: "1FMCU93138KD92008", vin: "1FMCU93138KD92008" };

  const vehicles = [
    { ...first, imageUrl: null },
    { ...second, imageUrl: "https://photos.test/second.jpg" },
  ];

  const model = { ...doc, page: { ...doc.page, vehicles } };

  const { html, drawings } = renderYardView(
    model,
    [],
    new Map([
      [first.id, "sedan"],
      [second.id, "van"],
    ]),
  );

  // The page needs the first car's drawing. The second loads its own if its photo fails.
  expect(drawings).toBe("sedan");
  expect(html).toContain('href="#si-sedan"');
  expect(html).toContain(`data-car="${second.vin}" data-drawing="van" data-body="van"`);

  // Without body types the rows stay as they were.
  expect(yardHtml(model, [])).not.toContain("si-");
});

test("URG model-page fallback rows show stock number, rewrite the href, and include stock-lookup guidance", () => {
  const doc = makeYardDocument({ makes: ["Acura"] });
  const [first] = doc.page.vehicles;

  if (!first) throw new Error("Expected a vehicle");

  const urgModel = {
    ...doc,
    yard: { ...doc.yard, source: "urgiis" as const },
    page: {
      ...doc.page,
      vehicles: [
        {
          ...first,
          stockNumber: "UI0212",
          detailsUrl: "https://tilghmansautoparts.com/used-parts/ACURA/ILX/UI0212/2017",
        },
      ],
    },
  };

  const html = yardHtml(urgModel, []);

  expect(html).toContain('href="https://tilghmansautoparts.com/used-parts/ACURA/ILX/#UI0212"');
  expect(html).not.toContain("/UI0212/2017");
  expect(html).toContain('Stock <span class="sr-only">number </span>UI0212');
  expect(html).toContain(
    'title="Opens this yard&#x27;s model list. Look for stock #UI0212 on the page."',
  );
  expect(html).toContain("View model list, opens in a new tab");
});

test("yard page keeps distinct ids, stand-ins, seeds, colors, and sort order across 3 no-VIN cars and 1 real VIN without leaking ~nv1:", () => {
  const realVin = "1FTFW1EV0AKA23366";
  const keyFord = "~nv1:picknpullsa:san-antonio:000000026776:g1";
  const keyHonda = "~nv1:picknpullsa:san-antonio:STK00007:g1";
  const keyToyota = "~nv1:picknpullsa:san-antonio:F31456:g1";

  const rows: (typeof YardListingRow.Type)[] = [
    {
      vin: keyFord,
      year: 2012,
      make: "Ford",
      model: "Escape",
      source_model: "ESCAPE",
      trim: "XLT",
      engine: "2.5L I4",
      color: "Blue",
      stock_number: "000000026776",
      section: null,
      row: "10",
      space: null,
      image_url: null,
      details_url: null,
      available_date: "2026-12-19",
      observed_arrival_at: null,
      first_seen_at: lastMonth,
      missing_since_at: null,
    },
    {
      vin: keyHonda,
      year: 2011,
      make: "Honda",
      model: "Civic",
      source_model: "CIVIC",
      trim: "LX",
      engine: "1.8L I4",
      color: "Red",
      stock_number: "STK00007",
      section: null,
      row: "22",
      space: null,
      image_url: null,
      details_url: null,
      available_date: "2026-12-19",
      observed_arrival_at: null,
      first_seen_at: lastMonth,
      missing_since_at: null,
    },
    {
      vin: keyToyota,
      year: 2010,
      make: "Toyota",
      model: "Camry",
      source_model: "CAMRY",
      trim: "LE",
      engine: "2.5L I4",
      color: "Green",
      stock_number: "F31456",
      section: null,
      row: "35",
      space: null,
      image_url: "https://cdn.example.test/toyota.jpg",
      details_url: null,
      available_date: "2026-12-19",
      observed_arrival_at: null,
      first_seen_at: lastMonth,
      missing_since_at: null,
    },
    {
      vin: realVin,
      year: 2010,
      make: "Chevrolet",
      model: "Malibu",
      source_model: "MALIBU",
      trim: "LT",
      engine: "2.4L I4",
      color: "Yellow",
      stock_number: "REAL-1",
      section: null,
      row: "41",
      space: null,
      image_url: null,
      details_url: null,
      available_date: "2026-12-19",
      observed_arrival_at: null,
      first_seen_at: lastMonth,
      missing_since_at: null,
    },
  ];

  const contexts = YardContext.contexts(
    [
      {
        source: "picknpullsa",
        code: "san-antonio",
        name: "PICK-n-PULL San Antonio",
        city: "San Antonio",
        state: "TX",
        lat: 29.31,
        lng: -98.58,
        count: rows.length,
        metadata: null,
        inventoryUrl: null,
        publishedAt: yesterday,
        departedAt: null,
        check: { at: yesterday, lastArrivalAt: yesterday },
      },
    ],
    {
      capturedAt: now,
      publications: [{ source: "picknpullsa", publishedAt: yesterday }],
      ownerHidden: [],
    },
  );

  const context = contexts[0];

  if (!context) throw new Error("Expected yard context");

  const route = YardDetailRoute.parse(context.yard.path.href);

  if (!route) throw new Error("Expected yard route");

  const catalog = ["Ford", "Honda", "Toyota", "Chevrolet"].map((name) => {
    const key = VehicleName.makeKey(VehicleName.makeName(name));

    if (key === null) throw new Error("Expected make key for " + name);

    return {
      key,
      slug: name.toLowerCase(),
      name,
      models: [],
    };
  });

  const doc = YardPage.document(context, route, catalog, rows, now, "https://junkyardindex.com");

  if (!doc) throw new Error("Expected yard page document");

  const docReversed = YardPage.document(
    context,
    route,
    catalog,
    [...rows].reverse(),
    now,
    "https://junkyardindex.com",
  );

  if (!docReversed) throw new Error("Expected reversed yard page document");

  const ids = doc.page.vehicles.map((v) => v.id);

  // Deterministic tiebreaker sort by id regardless of input row order.
  expect(ids).toEqual(docReversed.page.vehicles.map((v) => v.id));
  expect(new Set(ids).size).toBe(4);
  expect(ids).toEqual([...ids].sort());

  const expectedIds = [realVin, keyFord, keyHonda, keyToyota].map(VehicleKey.publicId).sort();
  expect(ids).toEqual(expectedIds);

  const byId = new Map(doc.page.vehicles.map((v) => [v.id, v]));
  expect(byId.get(realVin)?.vin).toBe(realVin);
  expect(byId.get(VehicleKey.publicId(keyFord))?.vin).toBe("");
  expect(byId.get(VehicleKey.publicId(keyHonda))?.vin).toBe("");
  expect(byId.get(VehicleKey.publicId(keyToyota))?.vin).toBe("");

  const bodyTypes = new Map(
    doc.page.vehicles.map((v) => [v.id, v.id === realVin ? ("sedan" as const) : null]),
  );

  const { html, drawings } = renderYardView(doc, [], bodyTypes);

  expect(html.match(/data-yard-vehicle-row/gu)).toHaveLength(4);
  expect(html).toContain(realVin);
  expect(html).toContain("000000026776");
  expect(html).toContain("STK00007");
  expect(html).toContain("F31456");

  // Photo-bearing no-VIN car carries its opaque hashed public id in data-car, never ~nv1:.
  expect(html).toContain(
    `data-car="${VehicleKey.publicId(keyToyota)}" data-drawing="covered" data-color="Green"`,
  );

  // Three no-photo cars (Ford Blue, Honda Red, Chevrolet Yellow) render distinct stand-in SVGs.
  const svgs = [...html.matchAll(/<svg aria-hidden="true" class="si"[\s\S]*?<\/svg>/gu)].map(
    (m) => m[0],
  );

  expect(svgs).toHaveLength(3);
  expect(new Set(svgs).size).toBe(3);

  const colors = [...html.matchAll(/--si-color:[^"]+/gu)].map((m) => m[0]);
  expect(new Set(colors).size).toBe(3);

  expect(drawings).toContain("covered");
  expect(drawings).toContain("sedan");
  expect(html).not.toContain("~nv1:");
  expect(drawings).not.toContain("~nv1:");
});

test("nearby yards list constrains mobile grid tracks so long names truncate without horizontal overflow", () => {
  const doc = makeYardDocument();

  const withNearby = {
    ...doc,
    context: {
      ...doc.context,
      nearby: [
        {
          name: "Pick-n-Pull Dallas West - Self-Service Auto Parts",
          href: "/junkyards/texas/pick-n-pull-dallas-west",
          city: "Dallas",
          state: "TX",
          miles: 9,
          count: 1185,
        },
      ],
    },
  };

  const html = yardHtml(withNearby, []);

  const nearbySection =
    html.match(/<section aria-labelledby="nearby-title"[\s\S]*?<\/section>/u)?.[0] ?? "";

  expect(nearbySection).toContain('<ul class="mt-4 grid grid-cols-1 gap-1 sm:grid-cols-2">');
  expect(nearbySection).toContain('<li class="min-w-0">');
});
