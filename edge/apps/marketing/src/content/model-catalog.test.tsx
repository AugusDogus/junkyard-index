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
      badgesUntil={null}
      yard={{
        name: "Norb's Auto Salvage",
        href: "/junkyards/wisconsin/norbs-auto-salvage",
        place: "Denmark, WI",
      }}
    />,
  );

  expect(html).toContain("Last checked Dec 13");
  expect(html).toContain("text-amber-800");
  expect(html).toContain("dark:text-amber-400");
  expect(html).not.toContain("Call before you go");
  expect(html).not.toContain("rounded-full");
  expect(html).not.toContain('<circle cx="12" cy="12" r="10"');
  expect(html).not.toContain("Yard listing");
  expect(html).not.toContain("listed as ");
  expect(html).toContain("Row 4");
  expect(html).toContain("2012 Honda Civic");
  expect(html).toContain('<span class="text-muted-foreground font-normal">EX</span>');
  expect(html).toContain("Norb&#x27;s Auto Salvage");
  expect(html).toContain(", Denmark, WI");
});

test("car page VehicleRow keeps Yard model when distinct, fixes all-caps color, deduplicates yard city, and shows only New pill", () => {
  const vehicle = YardListing.vehicle({
    vin: "1GCCS14W818123456",
    year: 2001,
    make: "Chevrolet",
    model: "S10",
    source_model: "S10/S15/SONOMA",
    trim: "LS",
    engine: "4.3L V6",
    color: "GRAY",
    stock_number: "1287-72805",
    section: "Domestic",
    row: "A 21",
    space: "5",
    image_url: null,
    details_url: "https://www.lkqpickyourpart.com/inventory/victorville-1287/2001-chevrolet-s10/",
    available_date: "2026-12-25",
    observed_arrival_at: null,
    first_seen_at: dec25,
    missing_since_at: null,
  });

  const html = renderToStaticMarkup(
    <VehicleRow
      vehicle={vehicle}
      source="pyp"
      layout="stacked"
      stale={null}
      badgesUntil={dec26}
      now={dec26}
      timeZone="America/Los_Angeles"
      yard={{
        name: "Pick Your Part - Victorville",
        href: "/junkyards/california/pick-your-part-victorville",
        place: "Victorville, CA",
        city: "Victorville",
        state: "CA",
      }}
    />,
  );

  expect(html).toContain("2001 Chevrolet S10");
  expect(html).toContain('<span class="text-muted-foreground font-normal">LS</span>');
  expect(html).toContain("Pick Your Part Victorville");
  expect(html).toContain(", CA");
  expect(html).not.toContain("Victorville, Victorville");
  expect(html).toContain("Section Domestic, Row A 21, Space 5");
  expect(html).toContain("Gray, 4.3L V6, listed as S10/S15/SONOMA");
  expect(html).toContain("In the yard since Dec 25");
  expect(html).toContain("sm:col-start-2 sm:row-start-1");
  expect(html).toContain("New");
  expect(html).toContain("data-yard-listing");
  expect(html).not.toContain("Yard listing");
  expect(html).toContain('Stock <span class="sr-only">number </span>1287-72805');
});

test("car page VehicleRow labels future yard dates as Available and omits New badge", () => {
  const futureVehicle = YardListing.vehicle({
    vin: "3FA6P0LU5ER260864",
    year: 2014,
    make: "Ford",
    model: "Fusion",
    source_model: "FUSION",
    trim: "SE Hybrid",
    engine: "2.0L I4",
    color: null,
    stock_number: "1287-72617",
    section: null,
    row: null,
    space: null,
    image_url: null,
    details_url: null,
    available_date: "2027-01-02",
    observed_arrival_at: null,
    first_seen_at: dec26,
    missing_since_at: null,
  });

  const html = renderToStaticMarkup(
    <VehicleRow
      vehicle={futureVehicle}
      source="pyp"
      layout="columns"
      stale={null}
      badgesUntil={dec26}
      now={dec26}
      timeZone="America/Los_Angeles"
    />,
  );

  expect(html).toContain("Available Jan 2, 2027");
  expect(html).not.toContain("In the yard since");
  expect(html).not.toContain(">New<");
});
