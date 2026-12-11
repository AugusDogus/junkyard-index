import { expect, test } from "bun:test";
import { RouterSearch, SearchUrl } from "./search-url.ts";

test("preserves literal query text, repeated values and the original saved-link encoding", () => {
  const query = "?q=000123&makes%5B%5D=Example%2C+Motors&makes%5B%5D=Honda&yardTypes%5B%5D=all";
  expect(RouterSearch.stringify(RouterSearch.parse(query))).toBe(query);
  const url = SearchUrl.parse(new URLSearchParams(query));
  expect(url).toEqual({
    query: "000123",
    facets: { makes: ["Example, Motors", "Honda"] },
    yardTypes: [],
  });
  expect(SearchUrl.format("/search", url)).toBe("/search" + query);

  for (const literal of ["true", "null", '["Ford"]', "001", "-1.50", "# 1 + 2"]) {
    const params = new URLSearchParams({ q: literal });
    expect(RouterSearch.parse(params.toString()).q).toBe(literal);
    expect(RouterSearch.stringify({ q: literal })).toBe("?" + params.toString());
  }
});

test("keeps locked facets and unrelated URL values when the buyer changes a query", () => {
  const before = new URLSearchParams("utm=partner&yards=Yard%2C+OH%2CNorth&yards%5B%5D=&q=ford");
  expect(SearchUrl.parse(before, ["Yard, OH"]).facets?.yards).toEqual(["Yard, OH", "North"]);
  expect(SearchUrl.update(before, { query: "Honda" }, ["yards"]).toString()).toBe(
    "q=Honda&yards=Yard%2C+OH%2CNorth&yards%5B%5D=&utm=partner",
  );
  expect(before.get("q")).toBe("ford");
});

test("distinguishes explicit all yards, implicit self-service and valid expression-owned filters", () => {
  expect(SearchUrl.parse(new URLSearchParams())).toEqual({});
  expect(SearchUrl.format("/search", { yardTypes: ["self_service"] })).toBe("/search");
  expect(SearchUrl.parse(new URLSearchParams("yardTypes=all"))).toEqual({ yardTypes: [] });
  const q = "yardType:full_service OR (make:Saab AND year:>=2000)";
  const url = SearchUrl.parse(new URLSearchParams({ q, syntax: "expression" }));
  expect(url.yardTypes).toEqual([]);
  expect(SearchUrl.format("/search", url)).toBe(
    "/search?" + new URLSearchParams({ q, syntax: "expression" }),
  );
  expect(
    SearchUrl.parse(new URLSearchParams({ q: q + " AND", syntax: "expression" })).yardTypes,
  ).toBeUndefined();
});

test("rejects incomplete or invalid areas and keeps an offered radius by itself", () => {
  expect(SearchUrl.parse(new URLSearchParams("lat=38&lng=-85&radius=50"))).toEqual({
    area: { lat: 38, lng: -85 },
    radius: 50,
  });
  expect(SearchUrl.parse(new URLSearchParams("lat=91&lng=-85&radius=50"))).toEqual({ radius: 50 });
  expect(SearchUrl.parse(new URLSearchParams("lat=38&lng=-85&radius=33"))).toEqual({});
  expect(RouterSearch.stringify(RouterSearch.parse("?__proto__=1&q=02"))).toBe("?q=02&__proto__=1");
});
