import { expect, test } from "bun:test";
import { formatYardDistance, matchesYardFilter } from "./yard-directory.ts";

const dallas = { name: "LKQ Pick Your Part Dallas", city: "Dallas", state: "TX", source: "lkq" };
const ontario = { name: "Pick-n-Pull Ontario", city: "Ontario", state: "CA", source: "pyp" };

test("the yard filter matches word starts across name, city, state and chain", () => {
  expect(matchesYardFilter(dallas, "")).toBe(true);
  expect(matchesYardFilter(dallas, "tx")).toBe(true);
  expect(matchesYardFilter(dallas, "LKQ")).toBe(true);
  expect(matchesYardFilter(dallas, "dal tx")).toBe(true);
  expect(matchesYardFilter(ontario, "tx")).toBe(false);
  // A state abbreviation does not match inside another word.
  expect(matchesYardFilter(ontario, "ta")).toBe(false);
  expect(matchesYardFilter(ontario, "pick n pull")).toBe(true);
  expect(matchesYardFilter(dallas, "dallas ca")).toBe(false);
});

test("distances read like road signs and need both locations", () => {
  const here = { lat: 32.78, lng: -96.8 };

  expect(formatYardDistance(null, { lat: 32.78, lng: -96.8 })).toBeNull();
  expect(formatYardDistance(here, { lat: null, lng: null })).toBeNull();
  expect(formatYardDistance(here, { lat: 32.781, lng: -96.801 })).toBe("<1 mi");
  expect(formatYardDistance(here, { lat: 32.85, lng: -96.8 })).toMatch(/^\d\.\d mi$/);
  // Dallas to Houston.
  expect(formatYardDistance(here, { lat: 29.76, lng: -95.37 })).toMatch(/^2\d\d mi$/);
});
