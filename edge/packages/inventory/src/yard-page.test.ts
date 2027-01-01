import { describe, expect, test } from "bun:test";
import { YardContext } from "./yard-context.ts";
import { YardDetailRoute } from "./yard-detail-route.ts";
import type { YardListingRow } from "./yard-listing.ts";
import { YardPage } from "./yard-page.ts";

const now = Date.UTC(2026, 11, 20, 12, 0, 0);
const yesterday = now - 86_400_000;
const lastMonth = now - 30 * 86_400_000;

function makeContext(name: string, city: string, state: string, count: number) {
  const contexts = YardContext.contexts(
    [
      {
        source: "pyp",
        code: "100",
        name,
        city,
        state,
        lat: 35.994,
        lng: -78.8986,
        count,
        metadata: null,
        inventoryUrl: null,
        publishedAt: yesterday,
        departedAt: null,
        check: { at: yesterday, lastArrivalAt: yesterday },
      },
    ],
    {
      capturedAt: now,
      publications: [{ source: "pyp", publishedAt: yesterday }],
      ownerHidden: [],
    },
  );

  const context = contexts[0];

  if (!context) throw new Error("Expected a yard context");

  return context;
}

const catalog = [{ key: "BMW", name: "BMW", slug: "bmw", models: [] }];

function vehicleRow(
  vin: string,
  make: string,
  model: string,
  availableDate: string,
): typeof YardListingRow.Type {
  return {
    vin,
    year: 2015,
    make,
    model,
    source_model: model,
    trim: null,
    engine: null,
    color: "Black",
    stock_number: "123",
    section: "Imports",
    row: "12",
    space: "4",
    image_url: null,
    details_url: null,
    available_date: availableDate,
    observed_arrival_at: null,
    first_seen_at: lastMonth,
    missing_since_at: null,
  };
}

describe("YardPage.document metadata", () => {
  test("includes live vehicle count and weekly arrivals while avoiding redundant city names", () => {
    const context = makeContext("Durham", "Durham", "NC", 3);
    const route = YardDetailRoute.parse(context.yard.path.href);

    if (!route) throw new Error("Expected yard route");

    const rows = [
      vehicleRow("WBA1", "BMW", "328i", "2026-12-19"),
      vehicleRow("WBA2", "BMW", "335i", "2026-11-20"),
      vehicleRow("WBA3", "Honda", "Civic", "2026-11-18"),
    ];

    const doc = YardPage.document(context, route, catalog, rows, now, "https://junkyardindex.com");

    if (!doc) throw new Error("Expected document");

    expect(doc.title).toBe("LKQ Pick Your Part - Durham Inventory (3 Vehicles)");
    expect(doc.description).toContain("3 vehicles at LKQ Pick Your Part - Durham in Durham, NC");
    expect(doc.description).toContain("(1 new this week)");
    expect(doc.description).toContain("Updated Dec 19, 2026.");
    expect(doc.alertSearchUrl).toBe(
      "/search?yards%5B%5D=LKQ+Pick+Your+Part+-+Durham&sources%5B%5D=pyp&yardTypes%5B%5D=all",
    );
    expect(doc.weeklyUrl).toBe(
      "/search?arrivalWindow%5B%5D=7d&yards%5B%5D=LKQ+Pick+Your+Part+-+Durham&sources%5B%5D=pyp&yardTypes%5B%5D=all",
    );
  });

  test("formats make subpage titles with in-stock counts and includes city when absent from headline", () => {
    const context = makeContext("Westside Yard", "Dayton", "OH", 3);
    const makePath = context.yard.path.href + "/make/bmw";
    const route = YardDetailRoute.parse(makePath);

    if (!route) throw new Error("Expected make route");

    const rows = [
      vehicleRow("WBA1", "BMW", "328i", "2026-12-19"),
      vehicleRow("WBA2", "BMW", "335i", "2026-11-20"),
      vehicleRow("WBA3", "Honda", "Civic", "2026-11-18"),
    ];

    const doc = YardPage.document(context, route, catalog, rows, now, "https://junkyardindex.com");

    if (!doc) throw new Error("Expected document");

    expect(doc.title).toBe("BMW at LKQ Pick Your Part - Westside Yard (2 in Stock) | Dayton, OH");
    expect(doc.description).toContain("(1 new this week)");
    expect(doc.description).toContain("yard row");
    expect(doc.alertSearchUrl).toBe(
      "/search?q=BMW&yards%5B%5D=LKQ+Pick+Your+Part+-+Westside+Yard&sources%5B%5D=pyp&yardTypes%5B%5D=all",
    );
    expect(doc.weeklyUrl).toBe(
      "/search?arrivalWindow%5B%5D=7d&q=BMW&yards%5B%5D=LKQ+Pick+Your+Part+-+Westside+Yard&sources%5B%5D=pyp&yardTypes%5B%5D=all",
    );
  });

  test("keeps a per-yard hidden yard page alive for 60 days with an honest empty state while sibling yards remain active", () => {
    const day = 86_400_000;
    const dec26 = Date.UTC(2026, 11, 26, 20, 0, 0);
    const expired31d = dec26 - 31 * day;
    const expired61d = dec26 - 61 * day;

    const activePublications: [
      { source: string; publishedAt: number },
      ...{ source: string; publishedAt: number }[],
    ] = [
      { source: "urgiis", publishedAt: dec26 },
      ...[
        "pyp",
        "row52",
        "pullapart",
        "wrenchapart",
        "upullrparts",
        "ipullupull",
        "gopullit",
        "pullnsave",
        "tearapart",
        "upullitwa",
        "partsgalore",
        "rtp",
        "nvpap",
        "pontiac",
        "aero",
        "vanderhaags",
        "chesterfield",
        "utpap",
        "tritown",
        "whitebradstreet",
        "midway",
        "rightway",
        "ddauto",
        "rivervalley",
        "fenix",
        "importapart",
        "army",
        "idipull",
        "bigd",
        "pullsavewa",
        "littleton",
        "joliet",
        "alln1",
        "grandpajohns",
        "pickers",
        "pipes",
        "uwrench",
        "millerstown",
        "pickapartva",
        "mccauley",
        "rustyhook",
        "aviation",
        "chaz",
        "citymotors",
        "awap",
        "clearsalvage",
        "aplus",
        "central",
        "northwest",
        "coutu",
        "kodak",
        "six03",
        "rohner",
        "pratt",
        "cars4parts",
        "meeks",
        "rmmdtp",
        "calton",
        "bigtruckpage",
        "speedys",
        "sandw",
        "denton",
        "beavers",
        "indianriver",
        "scotts",
        "oem",
        "dutchers",
        "alsauto",
        "chasencars",
        "weberbrothers",
        "hawaiiparts",
        "modernmuscle",
        "carsandparts",
        "spartan",
        "oemgarage",
        "hagerman",
        "kandr",
        "jimsimport",
        "lonestarimports",
        "alshned",
        "hollanderstores",
        "cstruck",
        "heavytruckparts",
        "allied",
        "byot",
        "vinplus",
        "harrys",
        "budget",
        "ipullupullca",
        "standardupic",
        "weller",
        "picknpullsa",
        "route34",
        "cfpickandpay",
        "jandj",
        "ewepullet",
        "luckyselfserve",
        "lomoca",
        "jacksused",
        "autorecycler",
        "upullitdavie",
      ].map((source) => ({ source, publishedAt: dec26 })),
    ];

    const contexts = YardContext.contexts(
      [
        {
          source: "urgiis",
          code: "fresh-yard",
          name: "Fresh URG",
          city: "Madison",
          state: "WI",
          lat: 43.1,
          lng: -89.4,
          count: 10,
          metadata: null,
          inventoryUrl: null,
          publishedAt: dec26,
          departedAt: null,
          check: { at: dec26, lastArrivalAt: dec26 },
        },
        {
          source: "urgiis",
          code: "norbs",
          name: "Norb's Auto Salvage",
          city: "Denmark",
          state: "WI",
          lat: 44.3,
          lng: -87.8,
          count: 25,
          metadata: null,
          inventoryUrl: null,
          publishedAt: expired31d,
          departedAt: null,
          check: { at: expired31d, lastArrivalAt: expired31d },
        },
        {
          source: "urgiis",
          code: "gone-61d",
          name: "Old URG Yard",
          city: "Green Bay",
          state: "WI",
          lat: 44.5,
          lng: -88.0,
          count: 5,
          metadata: null,
          inventoryUrl: null,
          publishedAt: expired61d,
          departedAt: null,
          check: { at: expired61d, lastArrivalAt: expired61d },
        },
      ],
      { capturedAt: dec26, publications: activePublications, ownerHidden: [] },
    );

    const fresh = contexts.find((ctx) => ctx.yard.code === "fresh-yard");
    const norbs = contexts.find((ctx) => ctx.yard.code === "norbs");
    const gone = contexts.find((ctx) => ctx.yard.code === "gone-61d");

    expect(fresh?.yard.dormant).toBeNull();
    expect(fresh?.yard.count).toBe(10);
    expect(norbs?.yard.dormant).toEqual({
      kind: "unconfirmed",
      since: new Date(expired31d).toISOString(),
    });
    expect(norbs?.yard.count).toBe(0);
    expect(gone).toBeUndefined();

    if (!norbs) throw new Error("Expected dormant context for norbs");
    const route = YardDetailRoute.parse(norbs.yard.path.href);

    if (!route) throw new Error("Expected route for norbs");

    const doc = YardPage.document(
      norbs,
      route,
      catalog,
      [vehicleRow("WBA1", "BMW", "328i", "2026-11-20")],
      dec26,
      "https://junkyardindex.com",
    );

    expect(doc?.page.total).toBe(0);
    expect(doc?.description).toContain("We couldn't confirm the inventory");
  });
});
