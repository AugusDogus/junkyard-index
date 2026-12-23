import { describe, expect, test } from "bun:test";
import {
  chainSearchHref,
  describeCarBoard,
  describeChain,
  describeChainDirectory,
  describeCity,
  describeRegion,
  describeRegionDirectory,
} from "./directory-metadata.ts";
import { describeMake } from "./make-catalog.ts";
import { describeModel } from "./model-catalog.ts";

const sampleYard = {
  name: "LKQ Pick Your Part - Baltimore",
  href: "/junkyards/maryland/pick-your-part-baltimore",
  city: "Baltimore",
  state: "MD",
  region: { name: "Maryland", country: "US" as const },
  count: 1200,
  service: "Self-service" as const,
  checkedLabel: null,
};

const secondYard = {
  ...sampleYard,
  name: "LKQ Pick Your Part - Edgewood",
  href: "/junkyards/maryland/pick-your-part-edgewood",
  city: "Edgewood",
  count: 850,
};

describe("directory and catalog SEO metadata", () => {
  test("describeRegion puts live yard count, vehicle count, weekly arrivals, and top cities in SERP metadata", () => {
    const meta = describeRegion({
      name: "Maryland",
      slug: "maryland",
      latest: Date.UTC(2026, 11, 20),
      current: 2,
      stale: null,
      weekly: 145,
      yards: [secondYard, sampleYard],
    });

    expect(meta.title).toBe("Junkyards in Maryland: 2 Yards, 2,050 Live Vehicles");
    expect(meta.description).toContain("2,050 live vehicles");
    expect(meta.description).toContain("(145 new this week)");
    expect(meta.description).toContain("including Baltimore and Edgewood");
  });

  test("describeCity formats multi-yard city titles and descriptions with live counts and featured yards", () => {
    const baltimoreSouth = {
      ...secondYard,
      name: "Crazy Rays Baltimore",
      city: "Baltimore",
    };

    const meta = describeCity({
      name: "Baltimore",
      slug: "baltimore",
      state: "MD",
      href: "/junkyards/maryland/city/baltimore",
      vehicles: 2050,
      yards: [baltimoreSouth, sampleYard],
    });

    expect(meta.title).toBe("Junkyards in Baltimore, MD: 2 Yards, 2,050 Live Vehicles");
    expect(meta.description).toContain(
      "2,050 live vehicles across 2 salvage yards in Baltimore, MD",
    );
    expect(meta.description).toContain(
      "including LKQ Pick Your Part - Baltimore and Crazy Rays Baltimore",
    );
  });

  test("describeChain includes vehicle count, yard count, and top cities", () => {
    const meta = describeChain(
      {
        name: "Wrench-A-Part",
        slug: "wrench-a-part",
        latest: Date.UTC(2026, 11, 20),
        current: 2,
        stale: null,
        yards: [sampleYard, secondYard],
      },
      "1 state",
    );

    expect(meta.title).toBe("Wrench-A-Part Inventory: 2,050 Live Vehicles (2 Yards)");
    expect(meta.description).toContain("2,050 live vehicles across 2 Wrench-A-Part salvage yards");
    expect(meta.description).toContain("including Baltimore and Edgewood");
    expect(meta.description).toContain("Updated Dec 20, 2026.");
  });

  test("chainSearchHref maps LKQ Pick Your Part to sources[]=pyp and other chains to unique yards[]", () => {
    const pypHref = chainSearchHref({
      slug: "lkq-pick-your-part",
      yards: [sampleYard, secondYard],
    });

    expect(pypHref).toBe("/search?sources%5B%5D=pyp&yardTypes%5B%5D=all");

    const pnpHref = chainSearchHref({
      slug: "pick-n-pull",
      yards: [
        { name: "PICK-n-PULL San Antonio" },
        { name: "PICK-n-PULL Austin" },
        { name: "pick-n-pull san antonio" },
      ],
    });

    const parsed = new URL(pnpHref, "https://junkyardindex.com");
    expect(parsed.pathname).toBe("/search");
    expect(parsed.searchParams.getAll("yards[]")).toEqual([
      "PICK-n-PULL San Antonio",
      "PICK-n-PULL Austin",
    ]);
    expect(parsed.searchParams.get("yardTypes[]")).toBe("all");
    expect(parsed.searchParams.has("q")).toBe(false);
  });

  test("describeRegionDirectory, describeChainDirectory, and describeCarBoard surface live totals", () => {
    const regionDir = describeRegionDirectory({
      latest: Date.UTC(2026, 11, 20),
      current: 2,
      stale: null,
      regions: [
        {
          name: "Maryland",
          slug: "maryland",
          latest: Date.UTC(2026, 11, 20),
          current: 2,
          stale: null,
          weekly: 10,
          yards: [sampleYard, secondYard],
        },
      ],
    });

    expect(regionDir.title).toBe("2 Junkyards with Live Inventory (2,050 Vehicles)");

    const chainDir = describeChainDirectory([
      {
        name: "LKQ Pick Your Part",
        slug: "lkq-pick-your-part",
        latest: Date.UTC(2026, 11, 20),
        current: 2,
        stale: null,
        yards: [sampleYard, secondYard],
      },
    ]);

    expect(chainDir.title).toBe("1 Junkyard Chain with Live Inventory (2,050 Vehicles)");
    expect(chainDir.description).toContain("including LKQ Pick Your Part");

    const board = describeCarBoard([
      { name: "Ford", href: "/cars/ford", count: 40000, common: true },
      { name: "Honda", href: "/cars/honda", count: 25000, common: true },
    ]);

    expect(board.title).toBe("Junkyard Inventory by Make: 65,000 Live Vehicles");
    expect(board.description).toContain("including Ford and Honda");
  });

  test("describeMake and describeModel include yard count, top models, and compact model year range", () => {
    const makeMeta = describeMake({
      key: "TESLA",
      slug: "tesla",
      name: "Tesla",
      count: 116,
      indexable: true,
      latest: Date.UTC(2026, 11, 20),
      current: 29,
      stale: null,
      totalYards: 29,
      models: [
        {
          name: "Model 3",
          slug: "model-3",
          title: "Tesla Model 3",
          count: 55,
          minYear: 2018,
          maxYear: 2024,
          indexable: true,
        },
        {
          name: "Model S",
          slug: "model-s",
          title: "Tesla Model S",
          count: 41,
          minYear: 2013,
          maxYear: 2022,
          indexable: true,
        },
      ],
      topYards: [],
    });

    expect(makeMeta.title).toBe("Tesla Junkyard Inventory: 116 Vehicles (29 Yards)");
    expect(makeMeta.description).toContain("including Model 3 and Model S");

    const modelMeta = describeModel(
      {
        make: { name: "Nissan", slug: "nissan" },
        model: {
          name: "350Z",
          slug: "350z",
          title: "Nissan 350Z",
          count: 153,
          minYear: 2003,
          maxYear: 2008,
          indexable: true,
        },
        siblings: [],
        yards: [
          {
            source: "pyp",
            code: "1",
            name: "LKQ",
            city: "Austin",
            state: "TX",
            region: { name: "Texas", country: "US" },
            href: "/junkyards/texas/lkq/make/nissan/model/350z",
            count: 5,
            minYear: 2003,
            maxYear: 2008,
            publishedAt: Date.UTC(2026, 11, 20),
            checkedAt: Date.UTC(2026, 11, 20),
            checkUnknown: false,
          },
        ],
        arrivals: [],
      },
      Date.UTC(2026, 11, 20, 12),
    );

    expect(modelMeta.title).toBe("Nissan 350Z Junkyard Inventory: 153 in Stock (2003-2008)");
    expect(modelMeta.description).toContain("153 Nissan 350Z donor vehicles (2003-2008)");
  });
});
