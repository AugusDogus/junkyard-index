import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createClient, type Client } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { HiddenSources } from "~/lib/hidden-source";
import { ProviderLinkSample, type YardRow } from "./provider-link-sample";

const DAY = 20_000;

function yards(source: string, count: number): YardRow[] {
  return Array.from({ length: count }, (_, index) => ({
    source,
    locationCode: `yard-${String(index).padStart(2, "0")}`,
  }));
}

describe("sample plan", () => {
  test("a multi-yard source samples three different yards, spread across its list, and moves on each day", () => {
    const today = ProviderLinkSample.plan(yards("pyp", 9), ["pyp"], DAY);
    expect(today.map((pick) => pick.locationCode)).toEqual([
      "yard-02",
      "yard-05",
      "yard-08",
    ]);
    const tomorrow = ProviderLinkSample.plan(yards("pyp", 9), ["pyp"], DAY + 1);
    expect(tomorrow.map((pick) => pick.locationCode)).toEqual([
      "yard-03",
      "yard-06",
      "yard-00",
    ]);
  });

  test("a single-yard source takes three picks from its yard, each from a different point in the alphabet of makes", () => {
    const picks = ProviderLinkSample.plan(yards("midway", 1), ["midway"], DAY);
    expect(picks).toHaveLength(3);
    expect(new Set(picks.map((pick) => pick.locationCode))).toEqual(
      new Set(["yard-00"]),
    );
    expect(new Set(picks.map((pick) => pick.makeFrom)).size).toBe(3);
  });

  test("a two-yard source covers both yards", () => {
    const picks = ProviderLinkSample.plan(
      yards("pickers", 2),
      ["pickers"],
      DAY,
    );
    expect(new Set(picks.map((pick) => pick.locationCode))).toEqual(
      new Set(["yard-00", "yard-01"]),
    );
  });

  test("only the requested sources are sampled, in their order, whatever order the yards come in", () => {
    const picks = ProviderLinkSample.plan(
      [...yards("pyp", 1), ...yards("row52", 1), ...yards("aero", 1)].reverse(),
      ["row52", "pyp"],
      DAY,
    );
    expect([...new Set(picks.map((pick) => pick.source))]).toEqual([
      "row52",
      "pyp",
    ]);
  });
});

let client: Client;
beforeEach(async () => {
  client = createClient({ url: ":memory:" });
  await client.executeMultiple(`
    create table yard_inventory (
      source text not null, location_code text not null,
      location_name text not null, location_city text not null,
      state_abbr text not null, lat real not null, lng real not null,
      vehicle_count integer not null, inventory_url text,
      last_published_at integer, updated_at integer not null,
      primary key (source, location_code)
    );
    create table vehicle (
      vin text primary key, source text not null, year integer not null,
      make text not null, model text not null, stock_number text,
      location_code text not null, location_name text not null,
      details_url text, missing_since_at integer
    );
    create index vehicle_yard_make_live_idx
      on vehicle (source, location_code, make, model)
      where missing_since_at is null;
  `);
});
afterEach(() => client.close());

async function addYard(source: string, code: string) {
  await client.execute({
    sql: "insert into yard_inventory values (?, ?, ?, 'City', 'TX', 0, 0, 1, null, null, 0)",
    args: [source, code, `${source} ${code}`],
  });
}

async function addVehicle(row: {
  vin: string;
  source: string;
  make: string;
  locationCode: string;
  detailsUrl: string | null;
  missing?: boolean;
}) {
  await client.execute({
    sql: "insert into vehicle values (?, ?, 2010, ?, 'Model', 'STK-1', ?, 'Yard', ?, ?)",
    args: [
      row.vin,
      row.source,
      row.make,
      row.locationCode,
      row.detailsUrl,
      row.missing ? 1 : null,
    ],
  });
}

describe("loading samples", () => {
  test("each vehicle pick is one indexed search of the yard's live vehicles", async () => {
    const query = ProviderLinkSample.vehicleQuery(drizzle(client), {
      source: "pyp",
      locationCode: "yard-00",
      makeFrom: "M",
    }).toSQL();
    const plan = await client.execute({
      sql: `explain query plan ${query.sql}`,
      args: query.params as never[],
    });
    expect(plan.rows.map((row) => String(row.detail))).toEqual([
      expect.stringContaining(
        "SEARCH vehicle USING INDEX vehicle_yard_make_live_idx (source=? AND location_code=? AND make>?)",
      ),
    ]);
    expect(query.sql).toContain("limit ?");
  });

  test("live vehicles resolve to the link their rows show; hidden, departed and linkless picks are skipped", async () => {
    await addYard("autorecycler", "a1");
    await addYard("midway", "MO38");
    await addYard("aero", "x");
    await addYard("row52", "r1");
    await addVehicle({
      vin: "1HGCM82633A004352",
      source: "autorecycler",
      make: "Honda",
      locationCode: "a1",
      detailsUrl: "https://ario.autorecycler.io/search?yard=1&inv=2",
    });
    await addVehicle({
      vin: "2HGCM82633A004352",
      source: "midway",
      make: "Ford",
      locationCode: "MO38",
      detailsUrl:
        "https://midwayupull.com/inventory/ANY/ANY/?k=1&id=MO38&view=table",
    });
    // Departed: not live, so not sampled.
    await addVehicle({
      vin: "3HGCM82633A004352",
      source: "row52",
      make: "Ford",
      locationCode: "r1",
      detailsUrl: "https://row52.com/Vehicle/Index/1",
      missing: true,
    });
    await addVehicle({
      vin: "4HGCM82633A004352",
      source: "aero",
      make: "Ford",
      locationCode: "x",
      detailsUrl: null,
    });
    await addYard("tearapart", "t1");

    const plans = await ProviderLinkSample.load(drizzle(client), {
      sources: ["autorecycler", "midway", "row52", "aero", "tearapart", "pyp"],
      hidden: HiddenSources.of(["tearapart"]),
      day: DAY,
    });

    expect(plans).toEqual([
      {
        source: "autorecycler",
        status: "check",
        samples: [
          {
            source: "autorecycler",
            vin: "1HGCM82633A004352",
            stockNumber: "STK-1",
            year: 2010,
            make: "Honda",
            model: "Model",
            locationCode: "a1",
            locationName: "Yard",
            // The stored legacy link, as pages show it after the Ario fix.
            destination: {
              kind: "inventory",
              href: "https://ario.autorecycler.io/yard/1?inventory=2",
            },
          },
        ],
        unlinked: [],
      },
      {
        source: "midway",
        status: "check",
        samples: [
          expect.objectContaining({
            vin: "2HGCM82633A004352",
            destination: {
              kind: "manual-search",
              href: "https://midwayupull.com/inventory/ANY/ANY/?k=1&id=MO38&view=table",
            },
          }),
        ],
        unlinked: [],
      },
      { source: "row52", status: "skipped", reason: "no_live_vehicles" },
      // Aero's rows link to its inventory page, whatever they store.
      {
        source: "aero",
        status: "check",
        samples: [
          expect.objectContaining({
            destination: {
              kind: "manual-search",
              href: "https://aeroautosalvage.com/vehicle-inventory/",
            },
          }),
        ],
        unlinked: [],
      },
      { source: "tearapart", status: "skipped", reason: "hidden" },
      { source: "pyp", status: "skipped", reason: "no_live_vehicles" },
    ]);
  });

  test("a live row with no usable link is counted, unless the site withholds a link it has on purpose (Pocatello)", async () => {
    await addYard("row52", "r1");
    await addYard("row52", "r2");
    await addVehicle({
      vin: "1HGCM82633A004352",
      source: "row52",
      make: "Honda",
      locationCode: "r1",
      detailsUrl: "https://row52.com/Vehicle/Index/1HGCM82633A004352",
    });
    await addVehicle({
      vin: "2HGCM82633A004352",
      source: "row52",
      make: "Honda",
      locationCode: "r2",
      detailsUrl: null,
    });
    await addYard("vinplus", "poc");
    await addVehicle({
      vin: "3HGCM82633A004352",
      source: "vinplus",
      make: "Ford",
      locationCode: "poc",
      detailsUrl:
        "https://vinplus.texnrewards.com/parts/u-pull-auto-parts-pocatello",
    });

    const plans = await ProviderLinkSample.load(drizzle(client), {
      sources: ["row52", "vinplus"],
      hidden: HiddenSources.of([]),
      day: DAY,
    });

    expect(plans).toEqual([
      {
        source: "row52",
        status: "check",
        samples: [expect.objectContaining({ vin: "1HGCM82633A004352" })],
        unlinked: [
          {
            vin: "2HGCM82633A004352",
            locationCode: "r2",
            locationName: "Yard",
          },
        ],
      },
      {
        source: "vinplus",
        status: "skipped",
        reason: "intentionally_unlinked",
      },
    ]);
  });
});
