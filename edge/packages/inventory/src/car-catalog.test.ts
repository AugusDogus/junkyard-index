import { expect, test } from "bun:test";
import { carSitemapPaths } from "./car-catalog.ts";

test("groups visible inventory before applying the national indexing threshold", () => {
  const rows = [
    { source: "pyp", make: "VW", model: "Golf LX", count: 13 },
    { source: "row52", make: "Volkswagen", model: "GOLF 4DR.", count: 7 },
    { source: "pyp", make: "Volkswagen", model: "Rabbit", count: 19 },
    { source: "pullapart", make: "Volkswagen", model: "Rabbit", count: 1 },
    { source: "pyp", make: "Toyota", model: "Ttoyota", count: 20 },
    { source: "row52", make: "Other", model: "Other", count: 20 },
  ];

  expect(carSitemapPaths(rows, new Set(["pullapart"]))).toEqual([
    "/cars/toyota",
    "/cars/volkswagen",
    "/cars/volkswagen/golf",
  ]);
  expect(carSitemapPaths(rows, new Set())).toContain("/cars/volkswagen/rabbit");
});
