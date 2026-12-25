import { test, expect } from "bun:test";
import { Schema } from "effect";
import {
  ALERT_TARGET_REQUIRED_MESSAGE,
  hasSavedSearchAlertTarget,
  RADIUS_LOCATION_REQUIRED_MESSAGE,
  radiusNeedsLocation,
  resolveSavedSearchCriteria,
  SavedSearchCommand,
  savedSearchCriteria,
  savedSearchCriteriaKey,
  savedSearchUrl,
  withSearchOrigin,
} from "./saved-search.ts";
import { SearchUrl } from "./search-url.ts";

test("missing stored yard types reopen all yards while saving a new search captures self-service", () => {
  expect(
    SearchUrl.format(
      "/search",
      savedSearchUrl("ford", { sortBy: "vehicles_year_asc", salvageYards: ["Stockton, CA"] }),
    ),
  ).toBe("/search?q=ford&yards%5B%5D=Stockton%2C+CA&yardTypes%5B%5D=all&sort=year-asc");
  expect(savedSearchCriteria({ query: "ford" })).toEqual({
    query: "ford",
    filters: { sortBy: "newest", yardTypes: ["self_service"] },
  });
});

test("round trips the VIN, an expression, a saved radius and a yard containing a comma", () => {
  const vin = "YV4C*85**********";

  for (const filters of [
    { vinPattern: vin },
    { expression: "make:FORD OR make:HONDA" },
    { salvageYards: ["Stockton, CA"], near: { lat: 34, lng: -123, radiusMiles: 25 } },
  ] as const) {
    const saved = savedSearchCriteria(savedSearchUrl("", filters));
    expect(saved.query).toBe("");
    expect(saved.filters).toMatchObject(filters);
  }
});

test("matching version ignores names, sort, facet order and cosmetic expression edits", () => {
  const a = {
    makes: ["HONDA", "Volvo"],
    expression: "make:Volvo AND year:2004",
    minYear: 1900,
    maxYear: 2027,
  };

  const b = {
    makes: ["Volvo", "HONDA", "Volvo"],
    expression: "(make:Volvo) year:2004",
    sortBy: "vehicles_distance",
  };

  expect(savedSearchCriteriaKey("", a, 2027)).toBe(savedSearchCriteriaKey("", b, 2027));
  expect(savedSearchCriteriaKey("", a, 2027)).not.toBe(
    savedSearchCriteriaKey("", { ...b, arrivalWindow: "24h" }, 2027),
  );
});

test("rejects unsupported criteria and user-owned authority at the inbound command boundary", () => {
  const create = { action: "create", name: "Truck", query: "ford", filters: {} };
  const decode = Schema.decodeUnknownOption(SavedSearchCommand, { onExcessProperty: "error" });
  expect(decode(create)._tag).toBe("Some");

  for (const change of [
    { userId: "elsewhere" },
    { tier: "full" },
    { query: "界".repeat(172) },
    { filters: { expression: "make:ford" } },
    { query: "", filters: { expression: "year:2004 OR make:ford" } },
    { filters: { vinPattern: "*****************" } },
    { filters: { minYear: 1885 } },
  ])
    expect(decode({ ...create, ...change })._tag).toBe("None");
});

test("a malformed 17-position saved-search draft is rejected by the command boundary", () => {
  const criteria = savedSearchCriteria({ query: "Austin/Mg/Triumph" });
  expect(Schema.is(SavedSearchCommand)({ action: "create", name: "Make", ...criteria })).toBe(
    false,
  );
});

test("hasSavedSearchAlertTarget rejects empty, yard-type-only, and sort-only searches while keeping VIN and filter searches", () => {
  expect(ALERT_TARGET_REQUIRED_MESSAGE).toBe(
    "Add a car first, so we know what to alert you about.",
  );

  for (const empty of [
    { query: "", filters: {} },
    { query: "   ", filters: { yardTypes: ["self_service"] as const, sortBy: "newest" } },
    { query: "", filters: { yardTypes: ["full_service"] as const, sortBy: "vehicles_distance" } },
    { query: "", filters: { arrivalWindow: "7d" as const, sortBy: "newest" } },
    { query: "", filters: { minYear: 1900, maxYear: 2027 } },
    { query: "", filters: { makes: ["   "], colors: [""] } },
  ]) {
    expect(hasSavedSearchAlertTarget(empty.query, empty.filters, 2027)).toBe(false);
  }

  for (const real of [
    { query: "Pontiac G6", filters: {} },
    { query: "", filters: { expression: "make:FORD OR make:HONDA" } },
    { query: "", filters: { vinPattern: "YV4C*85**********" } },
    { query: "", filters: { vinPattern: "1G2ZG558*64******", minYear: 2006, maxYear: 2008 } },
    { query: "", filters: { makes: ["Pontiac"] } },
    { query: "", filters: { trims: ["GT"] } },
    { query: "", filters: { engines: ["3.5L"] } },
    { query: "", filters: { transmissions: ["Manual"] } },
    { query: "", filters: { drivetrains: ["AWD"] } },
    { query: "", filters: { minYear: 2005 } },
    { query: "", filters: { maxYear: 2008 } },
    { query: "", filters: { colors: ["Black"] } },
    { query: "", filters: { states: ["TX"] } },
    { query: "", filters: { near: { lat: 30.2672, lng: -97.7431, radiusMiles: 50 as const } } },
    { query: "", filters: { salvageYards: ["Pull-A-Part Nashville"] } },
    { query: "", filters: { sources: ["row52" as const] } },
  ]) {
    expect(hasSavedSearchAlertTarget(real.query, real.filters, 2027)).toBe(true);
  }
});

test("resolveSavedSearchCriteria blocks a radius search without a location and keeps near when origin is known", () => {
  const withoutOrigin = withSearchOrigin({ query: "2006 Honda Civic", radius: 50 }, null);
  expect(radiusNeedsLocation(withoutOrigin)).toBe(true);
  expect(resolveSavedSearchCriteria(withoutOrigin)).toEqual({
    ok: false,
    reason: "missing_location",
    message: RADIUS_LOCATION_REQUIRED_MESSAGE,
  });

  const withOrigin = withSearchOrigin(
    { query: "2006 Honda Civic", radius: 50 },
    { lat: 30.2672, lng: -97.7431 },
  );

  expect(radiusNeedsLocation(withOrigin)).toBe(false);
  expect(resolveSavedSearchCriteria(withOrigin)).toEqual({
    ok: true,
    query: "2006 Honda Civic",
    filters: {
      yardTypes: ["self_service"],
      near: { lat: 30.2672, lng: -97.7431, radiusMiles: 50 },
      sortBy: "newest",
    },
  });

  const noRadius = withSearchOrigin({ query: "2006 Honda Civic" }, null);
  expect(radiusNeedsLocation(noRadius)).toBe(false);
  expect(resolveSavedSearchCriteria(noRadius)).toEqual({
    ok: true,
    query: "2006 Honda Civic",
    filters: {
      yardTypes: ["self_service"],
      sortBy: "newest",
    },
  });
});
