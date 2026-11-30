import { expect, test } from "bun:test";
import { ChesterfieldDonor, chesterfieldYardName } from "./donor.ts";
import { transformChesterfieldDonor, chesterfieldPhotoOrigin } from "./vehicle.ts";

const record = {
  yard: "Fort Lee",
  make: "HONDA",
  model: "Accord",
  year: "1990",
  color: "GOLD",
  body: "Sedan",
  engine: "2.2L 4cyl",
  position: "Import 13 F",
  arrivalDate: "10/20/2026",
  stock: "000000085373",
  vin: "1HGCB7669LA067658",
  images: [],
};

const asOf = Date.parse("2026-11-12T00:00:00Z");

test("emits the exact native yard and optional metadata from a date-bound donor", () => {
  const row = ChesterfieldDonor.parse(record, asOf);
  expect(row.status).toBe("available");

  if (row.status !== "available") throw new Error("Expected the fixture donor to be available");
  expect(transformChesterfieldDonor(row.donor, null, "https://example.invalid")).toMatchObject({
    locationCode: "Fort Lee",
    locationCity: "Prince George",
    make: "Honda",
    color: "Gold",
    vin: record.vin,
    row: record.position,
    availableDate: "2026-10-20T00:00:00.000Z",
    imageUrl: null,
  });
  expect(() =>
    transformChesterfieldDonor(row.donor, "0".repeat(64), "https://example.invalid"),
  ).toThrow();
  expect(ChesterfieldDonor.parse({ ...record, position: "HOLD" }, asOf)).toEqual({
    status: "incomplete",
    vin: record.vin,
  });
  expect(
    ChesterfieldDonor.parse(
      { ...record, arrivalDate: "11/13/2026", position: "Unknown", color: "invalid" },
      asOf,
    ),
  ).toMatchObject({
    status: "available",
    donor: { availableDate: null, position: null, color: null },
  });
});

test("restricts source yard names and the private delivery origin", () => {
  expect(chesterfieldYardName("Prince George")).toBeNull();
  expect(() => chesterfieldPhotoOrigin("https://example.invalid/proxy")).toThrow();
});
