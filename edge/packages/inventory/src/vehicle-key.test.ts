import { expect, test } from "bun:test";
import { projectVehicle, type Vehicle } from "./projection.ts";
import { PublishedVehicle } from "./published-vehicle.ts";
import { VehicleKey } from "./vehicle-key.ts";
import { YardListing, type YardListingRow } from "./yard-listing.ts";

test("normalizeYardId preserves leading zeros, ASCII-uppercases, encodes delimiters injectively, and rejects blank IDs", () => {
  expect(VehicleKey.PREFIX).toBe("~nv1:");
  expect(VehicleKey.normalizeYardId("000000026776")).toBe("000000026776");
  expect(VehicleKey.normalizeYardId("000000000443")).not.toBe(VehicleKey.normalizeYardId("443"));
  expect(VehicleKey.normalizeYardId("STK00007")).toBe("STK00007");
  expect(VehicleKey.normalizeYardId("stk003253")).toBe("STK003253");
  expect(VehicleKey.normalizeYardId("f31456")).toBe("F31456");
  expect(VehicleKey.normalizeYardId("F31456")).toBe("F31456");
  expect(VehicleKey.normalizeYardId("6M0541")).toBe("6M0541");
  expect(VehicleKey.normalizeYardId("26-286-3")).toBe("26-286-3");
  expect(VehicleKey.normalizeYardId("  row\t12   a:b%c  ")).toBe("ROW%2012%20A%3AB%25C");

  // Injective encoding: literal %3A / %20 / %25 never collide with encoded delimiters.
  expect(VehicleKey.normalizeYardId("a:b")).toBe("A%3AB");
  expect(VehicleKey.normalizeYardId("a%3Ab")).toBe("A%253AB");
  expect(VehicleKey.normalizeYardId("a b")).toBe("A%20B");
  expect(VehicleKey.normalizeYardId("a%20b")).toBe("A%2520B");

  expect(VehicleKey.normalizeYardId("")).toBeNull();
  expect(VehicleKey.normalizeYardId("   \t\n  ")).toBeNull();
});

test("format and parse roundtrip synthetic keys and reject malformed inputs", () => {
  const key = VehicleKey.format({
    source: "upullitne",
    yard: "omaha",
    yardId: "000000026776",
  });

  expect(key).toBe("~nv1:upullitne:omaha:000000026776:g1");
  expect(VehicleKey.parse(key ?? "")).toEqual({
    source: "upullitne",
    yard: "omaha",
    idNorm: "000000026776",
    gen: 1,
  });

  const gen2 = VehicleKey.format({
    source: "autorecycler",
    yard: "ario:abc-1",
    yardId: "f31456",
    gen: 2,
  });

  expect(gen2).toBe("~nv1:autorecycler:ario%3Aabc-1:F31456:g2");
  expect(VehicleKey.parse(gen2 ?? "")).toEqual({
    source: "autorecycler",
    yard: "ario:abc-1",
    idNorm: "F31456",
    gen: 2,
  });

  for (const bad of [
    "",
    "1HGCM82633A004352",
    "~nv1:only:three:g1",
    "~nv1:a:b:C:g0",
    "~nv1:a:b:C:g01",
    "~nv1:a:b:lower:g1",
    "~nv1:a:b:BAD%ZZ:g1",
    "~nv1::yard:ID:g1",
    "~nv1:src::ID:g1",
  ])
    expect(VehicleKey.parse(bad)).toBeNull();

  expect(VehicleKey.format({ source: "", yard: "y", yardId: "1" })).toBeNull();
  expect(VehicleKey.format({ source: "s", yard: " ", yardId: "1" })).toBeNull();
  expect(VehicleKey.format({ source: "s", yard: "y", yardId: "   " })).toBeNull();
  expect(VehicleKey.format({ source: "s", yard: "y", yardId: "1", gen: 0 })).toBeNull();
  expect(VehicleKey.format({ source: "s", yard: "y", yardId: "1", gen: 1.5 })).toBeNull();

  // withGeneration preserves encoded segments without double-encoding.
  expect(VehicleKey.withGeneration("~nv1:autorecycler:ario%3Aabc-1:A%3AB%20C:g1", 2)).toBe(
    "~nv1:autorecycler:ario%3Aabc-1:A%3AB%20C:g2",
  );
  expect(VehicleKey.withGeneration("1HGCM82633A004352", 2)).toBeNull();
  expect(VehicleKey.withGeneration("~nv1:s:y:ID:g1", 0)).toBeNull();

  expect(VehicleKey.yardPrefix("autorecycler", "ario:1")).toEqual({
    start: "~nv1:autorecycler:ario%3A1:",
    end: "~nv1:autorecycler:ario%3A1;",
  });
  expect(VehicleKey.yardPrefix("", "yard")).toBeNull();
});

test("isSynthetic, isRealVin, and displayVin isolate ~nv1: while passing real and odd VINs untouched", () => {
  const synthetic = "~nv1:upullitne:omaha:000000026776:g1";
  const standard = "1HGCM82633A004352";
  const pre1981 = "3R67F100001";
  const typo16 = "1HGCM82633A00435";

  expect(VehicleKey.isSynthetic(synthetic)).toBe(true);
  expect(VehicleKey.isRealVin(synthetic)).toBe(false);
  expect(VehicleKey.displayVin(synthetic)).toBeNull();
  expect(VehicleKey.publicId(synthetic)).toMatch(/^nv-[0-9a-f]{16}$/u);
  expect(VehicleKey.publicId(synthetic)).not.toContain("~nv1:");
  expect(VehicleKey.publicId(synthetic)).not.toBe(
    VehicleKey.publicId("~nv1:upullitne:omaha:000000026777:g1"),
  );

  for (const vin of [standard, pre1981, typo16]) {
    expect(VehicleKey.isSynthetic(vin)).toBe(false);
    expect(VehicleKey.isRealVin(vin)).toBe(true);
    expect(VehicleKey.displayVin(vin)).toBe(vin);
    expect(VehicleKey.publicId(vin)).toBe(vin);
  }

  expect(VehicleKey.isSynthetic("")).toBe(false);
  expect(VehicleKey.isRealVin("")).toBe(false);
  expect(VehicleKey.displayVin("")).toBe("");
});

test("projectVehicle, PublishedVehicle.pattern, and YardListing never leak ~nv1:", () => {
  const synthetic = "~nv1:upullitne:omaha:000000026776:g1";

  const row: typeof Vehicle.Type = {
    vin: synthetic,
    source: "upullitne",
    year: 2003,
    make: "Ford",
    model: "Explorer",
    source_make: "FORD",
    source_model: "EXPLORER",
    color: "Blue",
    stock_number: "000000026776",
    image_url: null,
    available_date: "2026-12-20",
    location_code: "omaha",
    location_name: "U-Pull-It Omaha",
    location_city: "Omaha",
    state: "Nebraska",
    state_abbr: "NE",
    lat: 41.2565,
    lng: -95.9345,
    section: "SUV",
    row: "14",
    space: "3",
    details_url: null,
    parts_url: null,
    prices_url: null,
    engine: "4.0L V6",
    trim: "XLT",
    transmission: "Automatic",
    first_seen_at: 1_790_000_000_000,
    first_sighting: "arrival",
    missing_since_at: null,
    missing_run_count: 0,
    observed_arrival_at: 1_790_000_000_000,
  };

  const projected = projectVehicle(row, undefined);

  expect(projected.objectID).toBe(synthetic);
  expect(projected.vin).toBe("");
  expect(projected.vinPrefixes).toEqual([]);
  expect(projected.vinPositionTokens).toEqual([]);
  expect(projected.searchTokens.some((t) => t.includes("~nv1") || t.includes("nv1"))).toBe(false);
  expect(PublishedVehicle.pattern(synthetic, 2003)).toBeNull();
  expect(PublishedVehicle.pattern("~nv1:a:b:00000:g1", 2003)).toBeNull();

  const listingRow: typeof YardListingRow.Type = {
    vin: synthetic,
    year: row.year,
    make: row.make,
    model: row.model,
    source_model: row.source_model,
    trim: row.trim,
    engine: row.engine,
    color: row.color,
    stock_number: row.stock_number,
    section: row.section,
    row: row.row,
    space: row.space,
    image_url: row.image_url,
    details_url: row.details_url,
    available_date: row.available_date,
    observed_arrival_at: row.observed_arrival_at,
    first_seen_at: row.first_seen_at,
    missing_since_at: row.missing_since_at,
  };

  const listingPage = YardListing.page([listingRow], { kind: "yard" }, 1);
  expect(listingPage?.vehicles[0]?.vin).toBe("");
  expect(JSON.stringify(listingPage)).not.toContain("~nv1:");
});
