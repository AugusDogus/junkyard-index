import { expect, test } from "bun:test";
import { carSitemapPaths, makeBoard } from "./car-catalog.ts";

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

test("lists common and rare makes after combining visible spellings", () => {
  const rows = [
    { source: "pyp", make: "VW", model: "Golf", count: 3 },
    { source: "row52", make: "Volkswagen", model: "Rabbit", count: 17 },
    { source: "pyp", make: "Ford", model: "Edge", count: 19 },
    { source: "pyp", make: "Buick", model: "Century", count: 19 },
    { source: "pyp", make: "AMC", model: "Eagle", count: 1 },
    { source: "hidden", make: "Ford", model: "F150", count: 2 },
  ];

  expect(makeBoard(rows, new Set(["hidden"]))).toEqual([
    { href: "/cars/volkswagen", name: "Volkswagen", count: 20, common: true },
    { href: "/cars/buick", name: "Buick", count: 19, common: false },
    { href: "/cars/ford", name: "Ford", count: 19, common: false },
  ]);
});
