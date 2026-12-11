import { expect, test } from "bun:test";
import { recordedGuestPage } from "./browser-guest.ts";

test("guest fixture pages keep captured card order and count eligible vehicles beyond the cap", () => {
  const projection = Array.from({ length: 30 }, (_, i) => ({
    vin: "VIN" + i,
    make: i < 10 ? "AUDI" : "FORD",
    isMissing: i === 2,
    yardTypes: i === 3 ? ["full_service"] : ["self_service"],
  }));

  const records = { projection };
  const defaultPage = recordedGuestPage(records, "");
  expect(defaultPage.nbHits).toBe(28);
  expect(defaultPage.hits).toHaveLength(24);
  expect(defaultPage.hits.at(-1)?.vin).toBe("VIN25");
  const audi = recordedGuestPage(records, "audi");
  expect(audi.nbHits).toBe(8);
  expect(audi.hits.map((hit) => hit.vin)).toEqual([
    "VIN0",
    "VIN1",
    "VIN4",
    "VIN5",
    "VIN6",
    "VIN7",
    "VIN8",
    "VIN9",
  ]);
});
