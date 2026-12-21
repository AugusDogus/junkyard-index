import { describe, expect, test } from "bun:test";
import { CityDirectory } from "./city-directory.ts";

describe("CityDirectory.group", () => {
  test("groups multi-yard cities, omits single-yard towns, and orders by live vehicle count", () => {
    const yards = [
      { city: "Austin", state: "TX", count: 800, name: "Yard A" },
      { city: "Houston", state: "TX", count: 1200, name: "Yard B" },
      { city: "houston", state: "TX", count: 900, name: "Yard C" },
      { city: "Houston", state: "TX", count: 700, name: "Yard D" },
      { city: "San Antonio", state: "TX", count: 1500, name: "Yard E" },
      { city: "San Antonio", state: "TX", count: 1400, name: "Yard F" },
    ];

    const cities = CityDirectory.group("texas", yards, (yard) => yard.count);

    expect(
      cities.map((c) => ({
        name: c.name,
        href: c.href,
        count: c.yards.length,
        vehicles: c.vehicles,
      })),
    ).toEqual([
      {
        name: "San Antonio",
        href: "/junkyards/texas/city/san-antonio",
        count: 2,
        vehicles: 2900,
      },
      {
        name: "Houston",
        href: "/junkyards/texas/city/houston",
        count: 3,
        vehicles: 2800,
      },
    ]);
  });
});
