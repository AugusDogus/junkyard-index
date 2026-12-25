import { expect, test } from "bun:test";
import { YardListing, type YardListingRow } from "./yard-listing.ts";

const now = Date.UTC(2026, 11, 20);
const day = 86_400_000;

// Car 0 is the newest. Makes cycle through three spellings of two makes.
const rows = Array.from({ length: 150 }, (_, i): typeof YardListingRow.Type => ({
  vin: `VIN${i}`,
  year: 2010,
  make: ["CHEVY", "Chevrolet", "Honda"][i % 3] ?? "",
  model: i % 3 === 2 ? "Civic" : "Silverado 1500",
  source_model: null,
  trim: null,
  engine: null,
  color: null,
  stock_number: null,
  section: null,
  row: null,
  space: null,
  image_url: null,
  details_url: null,
  available_date: null,
  observed_arrival_at: now - i * day,
  first_seen_at: now,
  missing_since_at: i === 1 ? now : null,
})).toReversed();

const vins = (scope: Parameters<typeof YardListing.page>[1], page: number) =>
  YardListing.page(rows, scope, page)?.vehicles.map((vehicle) => vehicle.vin);

test("pages a yard newest first and skips missing cars", () => {
  expect(vins({ kind: "yard" }, 1)?.slice(0, 3)).toEqual(["VIN0", "VIN2", "VIN3"]);
  expect(vins({ kind: "yard" }, 2)?.at(-1)).toBe("VIN149");
  expect(vins({ kind: "yard" }, 2)).toHaveLength(49);
  expect(vins({ kind: "yard" }, 3)).toBeUndefined();
});

test("groups every spelling of a make in the scope and the make counts", () => {
  const chevrolet = { kind: "make", makeKey: "CHEVROLET" } as const;

  expect(vins(chevrolet, 1)?.slice(0, 3)).toEqual(["VIN0", "VIN3", "VIN4"]);
  expect(vins({ kind: "model", makeKey: "HONDA", modelKey: "CIVIC" }, 1)).toHaveLength(50);

  expect(
    YardListing.display(rows, chevrolet, now, [
      { key: "HONDA", slug: "honda" },
      { key: "CHEVROLET", slug: "chevrolet" },
    ]),
  ).toEqual({
    makes: [
      { key: "CHEVROLET", slug: "chevrolet", name: "Chevrolet", count: 99 },
      { key: "HONDA", slug: "honda", name: "Honda", count: 50 },
    ],
    weekly: 5,
  });
});
