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
  });
});
