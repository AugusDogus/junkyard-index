import { describe, expect, test } from "bun:test";
import { YardContext } from "@junkyard-index/inventory/yard-context";
import { YardDetailRoute } from "@junkyard-index/inventory/yard-detail-route";
import type { YardListingRow } from "@junkyard-index/inventory/yard-listing";
import { YardPage } from "@junkyard-index/inventory/yard-page";
import { renderYardView, type LocalYardBounty } from "./YardView.tsx";

const now = Date.UTC(2026, 11, 20, 12, 0, 0);
const yesterday = now - 86_400_000;
const lastMonth = now - 30 * 86_400_000;

function makeYardDocument() {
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
        count: 1,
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

  if (!context) throw new Error("Expected a yard context");

  const route = YardDetailRoute.parse(context.yard.path.href);

  if (!route) throw new Error("Expected a yard route");

  const rows: readonly (typeof YardListingRow.Type)[] = [
    {
      vin: "4S4WX85C364400001",
      year: 2006,
      make: "Subaru",
      model: "B9 Tribeca",
      source_model: "B9 Tribeca",
      trim: null,
      engine: null,
      color: "Silver",
      stock_number: "123",
      section: "Imports",
      row: "12",
      space: "4",
      image_url: null,
      details_url: null,
      available_date: "2026-12-19",
      observed_arrival_at: null,
      first_seen_at: lastMonth,
      missing_since_at: null,
    },
  ];

  const doc = YardPage.document(
    context,
    route,
    [{ key: "Subaru", name: "Subaru", slug: "subaru", models: [] }],
    rows,
    now,
    "https://junkyardindex.com",
  );

  if (!doc) throw new Error("Expected a yard document");

  return doc;
}

describe("YardView local bounties strip", () => {
  test("renders net puller payout separately from shipping and uses neutral heading", () => {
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

    const html = renderYardView(doc, bounties);

    expect(html).toContain("Parts requests near this yard");
    expect(html).toContain("Puller gets $85");
    expect(html).toContain(" · +$35 shipping");
    expect(html).toContain("2 matching cars on this lot");
    expect(html).not.toContain("Earn up to $100");
    expect(html).not.toContain("Earn $100");
    expect(html).not.toContain("pulling parts here");
    expect(html).not.toContain("$100");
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

    const html = renderYardView(doc, bounties);

    expect(html).toContain("Parts requests near this yard");
    expect(html).toContain("Puller gets $100");
    expect(html).toContain("18 mi from buyer");
    expect(html).not.toContain("shipping");
  });
});
