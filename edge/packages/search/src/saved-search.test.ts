import { test, expect } from "bun:test";
import { Schema } from "effect";
import {
  SavedSearchCommand,
  savedSearchCriteria,
  savedSearchCriteriaKey,
  savedSearchUrl,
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
