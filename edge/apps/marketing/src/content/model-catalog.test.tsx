import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { YardListing } from "@junkyard-index/inventory/yard-listing";
import { VehicleRow } from "../components/yard/VehicleRow.tsx";
import { describeModel, yardLabel, type ModelPage } from "./model-catalog.ts";

const dec26 = Date.UTC(2026, 11, 26, 20, 0, 0);
const dec13 = Date.UTC(2026, 11, 13, 12, 13, 17);
const dec25 = Date.UTC(2026, 11, 25, 12, 0, 0);

const samplePage: ModelPage = {
  make: { name: "Honda", slug: "honda" },
  model: {
    name: "Civic",
    slug: "civic",
    title: "Honda Civic",
    count: 15,
    minYear: 2008,
    maxYear: 2019,
    indexable: false,
  },
  siblings: [],
  yards: [
    {
      source: "urgiis",
      code: "norbs",
      name: "Norb's Auto Salvage",
      city: "Denmark",
      state: "WI",
      region: { name: "Wisconsin", country: "US" },
      href: "/junkyards/wisconsin/norbs-auto-salvage/make/honda/model/civic",
      count: 10,
      minYear: 2008,
      maxYear: 2018,
      // Source-level publication is fresh (dec25), while this yard's own check is stale (dec13).
      publishedAt: dec25,
      checkedAt: dec13,
      checkUnknown: false,
    },
    {
      source: "urgiis",
      code: "fresh",
      name: "Fresh URG Yard",
      city: "Madison",
      state: "WI",
      region: { name: "Wisconsin", country: "US" },
      href: "/junkyards/wisconsin/fresh-urg-yard/make/honda/model/civic",
      count: 5,
      minYear: 2012,
      maxYear: 2019,
      publishedAt: dec25,
      checkedAt: dec25,
      checkUnknown: false,
    },
  ],
  arrivals: [],
};

test("model pages compute per-yard Last checked <Mon D> labels independently within a multi-yard source", () => {
  const [norbs, fresh] = samplePage.yards;

  if (!norbs || !fresh) throw new Error("Expected two yards");

  expect(yardLabel(norbs, dec26)).toBe("Last checked Dec 13");
  expect(yardLabel(fresh, dec26)).toBeNull();

  const meta = describeModel(samplePage, dec26);
  expect(meta.current).toBe(1);
  expect(meta.latest).toBe(dec25);
  expect(meta.stale).toBeNull();
});

test("car page VehicleRow renders both Last checked <Mon D> and Call before you go for stale yards", () => {
  const vehicle = YardListing.vehicle({
    vin: "1HGFA16528L000001",
    year: 2012,
    make: "Honda",
    model: "Civic",
    source_model: "CIVIC",
    trim: "EX",
    engine: "1.8L",
    color: "Silver",
    stock_number: "N123",
    section: null,
    row: "4",
    space: null,
    image_url: null,
    details_url: null,
    available_date: "2026-12-10",
    observed_arrival_at: null,
    first_seen_at: dec13,
    missing_since_at: null,
  });

  const html = renderToStaticMarkup(
    <VehicleRow
      vehicle={vehicle}
      source="urgiis"
      layout="stacked"
      stale="Last checked Dec 13"
      callBeforeYouGo
      badgesUntil={null}
      yard={{
        name: "Norb's Auto Salvage",
        href: "/junkyards/wisconsin/norbs-auto-salvage",
        place: "Denmark, WI",
      }}
    />,
  );

  expect(html).toContain("Last checked Dec 13");
  expect(html).toContain("Call before you go");
  expect(html).toContain("rounded-full");
  expect(html).toContain("bg-[oklch(0.962_0.059_95.617)]");
  expect(html).toContain('<circle cx="12" cy="12" r="10"');
  expect(html).toContain('<polyline points="12 6 12 12 16 14"');
});
