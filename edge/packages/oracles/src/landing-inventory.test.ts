import type { MapYard } from "@junkyard-index/inventory/landing-page";
import { expect, test } from "bun:test";
import { recordedLandingInventory, builtLandingInventory } from "./landing-inventory.ts";

const yard: MapYard = {
  source: "row52",
  code: "example",
  name: "Example",
  city: "Calgary",
  state: "AB",
  lat: 51.02,
  lng: -113.95,
  address: null,
  phone: null,
  email: null,
  vehicleCount: 47,
  path: { href: "/junkyards/alberta/example" },
  website: null,
};

function archive(count: number) {
  const model =
    "a:" + JSON.stringify(["$", "map", null, { yards: [{ ...yard, vehicleCount: count }] }]) + "\n";

  const [first, last] = [model.slice(0, 12), model.slice(12)];

  return [first, last]
    .map((text) => "<script>self.__next_f.push(" + JSON.stringify([1, text]) + ")</script>")
    .join("");
}

test("reads ordered inventory when a production flight row spans multiple chunks", () => {
  expect(recordedLandingInventory(archive(47), false).yards).toEqual([yard]);
  expect(recordedLandingInventory(archive(46), false).yards).not.toEqual([yard]);
  expect(() => recordedLandingInventory(archive(47), true)).toThrow("arrivals");
  expect(() => recordedLandingInventory(archive(47) + archive(47), false)).toThrow("yards");
});

test("missing or invalid island inventory fails before the empty directory can pass", () => {
  expect(() => builtLandingInventory("", false)).toThrow("YardMap");
  expect(() =>
    builtLandingInventory(
      '<astro-island component-export="YardMap" props=\'{"yards":[1,[]]}\'></astro-island>',
      false,
    ),
  ).toThrow();
});
