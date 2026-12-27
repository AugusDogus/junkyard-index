import { describe, expect, test } from "bun:test";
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

    const stripHtml = bountiesStripHtml(renderYardView(doc, bounties));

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

    const stripHtml = bountiesStripHtml(renderYardView(doc, bounties));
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

    const strip3 = bountiesStripHtml(renderYardView(doc, threeBounties));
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

    const strip4 = bountiesStripHtml(renderYardView(doc, fourBounties));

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

    const html = renderYardView(doc, bounties);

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

    const html = renderYardView(doc, []);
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
    const html = renderYardView(doc, []);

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
    const html = renderYardView(doc, []);
    const beforeDetails = html.split("<details")[0] ?? "";

    expect(beforeDetails).toContain("/make/volvo");
    expect(html).toContain("More makes (+6)");
  });

  test("right-aligns contact and alert CTA groups with secondary actions left and primary action right", () => {
    const doc = makeYardDocument({ makes: ["Ford", "Honda"] });
    const html = renderYardView(doc, []);

    const appleIndex = html.indexOf("Apple Maps");
    const directionsIndex = html.indexOf("Directions");
    expect(appleIndex).toBeGreaterThan(-1);
    expect(directionsIndex).toBeGreaterThan(appleIndex);

    const searchIndex = html.indexOf("Search every yard");
    const plansIndex = html.indexOf("See alert plans");
    expect(searchIndex).toBeGreaterThan(-1);
    expect(plansIndex).toBeGreaterThan(searchIndex);
    expect(html).toContain("sm:justify-end");
  });

  test("preserves photo data attributes and the Row pill", () => {
    const doc = makeYardDocument({ makes: ["Ford", "Honda"] });
    const html = renderYardView(doc, []);

    expect(html).toContain("data-yard-photo");
    expect(html).toContain('data-original="https://cdn.example.test/donor-1.jpg"');
    expect(html).toContain("Row 700");
  });
});

describe("YardView yard_puller_cta_v1 eligibility", () => {
  const sampleBounty: LocalYardBounty = {
    id: "bounty-1",
    partName: "Alternator",
    yearMin: 2010,
    yearMax: 2015,
    make: "Subaru",
    model: "Outback",
    bountyCents: 9000,
    pullerPayoutCents: 7650,
    shippingCents: 0,
    matchKind: "nearby",
    matchingVehiclesCount: 0,
    distanceMiles: 12,
  };

  test("emits puller CTA marker only for active Self-service page 1 yards with verified 0 bounties", () => {
    const doc = makeYardDocument();
    const html = renderYardView(doc, [], { bountiesVerified: true });

    expect(html).toContain('data-exp-yard-puller="yard_puller_cta_v1"');
    expect(html).toContain('data-exp-yard-city="San Antonio"');
    expect(html).toContain('data-exp-yard-state="TX"');
    expect(html).toContain('data-exp-has-chain="false"');

    const chainDoc = {
      ...doc,
      context: {
        ...doc.context,
        chain: { name: "PICK-n-PULL", href: "/chains/pick-n-pull", yards: 24 },
      },
    };

    const chainHtml = renderYardView(chainDoc, [], { bountiesVerified: true });

    expect(chainHtml).toContain('data-exp-yard-puller="yard_puller_cta_v1"');
    expect(chainHtml).toContain('data-exp-has-chain="true"');
  });

  test("suppresses puller CTA marker for Full-service, dormant, page > 1, active bounties, and unverified bounty reads", () => {
    const doc = makeYardDocument();

    const fullServiceDoc = {
      ...doc,
      yard: { ...doc.yard, service: "Full-service" },
    };

    expect(renderYardView(fullServiceDoc, [], { bountiesVerified: true })).not.toContain(
      "data-exp-yard-puller",
    );

    const dormantDoc = {
      ...doc,
      yard: { ...doc.yard, dormant: { kind: "emptied" as const, since: "2026-12-19" } },
    };

    expect(renderYardView(dormantDoc, [], { bountiesVerified: true })).not.toContain(
      "data-exp-yard-puller",
    );

    const pageTwoDoc = {
      ...doc,
      page: { ...doc.page, page: 2 },
    };

    expect(renderYardView(pageTwoDoc, [], { bountiesVerified: true })).not.toContain(
      "data-exp-yard-puller",
    );

    const withBountiesHtml = renderYardView(doc, [sampleBounty], { bountiesVerified: true });

    expect(withBountiesHtml).not.toContain("data-exp-yard-puller");
    expect(withBountiesHtml).toContain(
      'href="/bounties?action=become-puller&amp;yard=PICK-n-PULL+San+Antonio&amp;city=San+Antonio&amp;state=TX"',
    );

    expect(renderYardView(doc, [], { bountiesVerified: false })).not.toContain(
      "data-exp-yard-puller",
    );
  });
});

describe("YardView vehicle photo lightbox triggers", () => {
  test("wraps donor photos in lightbox trigger buttons and opens lightbox from non-linked titles", () => {
    const manualDoc = makeYardDocument({ makes: ["Ford"] });
    const manualHtml = renderYardView(manualDoc, []);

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

    const deepHtml = renderYardView(deepLinkedDoc, []);
    expect(deepHtml).toContain("data-yard-photo-trigger");
    expect(deepHtml).toContain("data-yard-listing");
    expect(deepHtml).not.toContain("data-yard-photo-open");
  });
});
