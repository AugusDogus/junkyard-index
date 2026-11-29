import { describe, expect, test } from "bun:test";
import { FixtureVehicle } from "./fixture";
import {
  answerAlgoliaRequest,
  answerSearch,
  isAlgoliaHost,
} from "./mock-search";

function vehicle(record: Record<string, unknown>): FixtureVehicle {
  const parsed = FixtureVehicle.parse({
    color: "Blue",
    source: "pyp",
    state: "California",
    stateAbbr: "CA",
    locationName: "Fixture Yard",
    yardTypes: ["self_service"],
    availableDateTs: 1,
    arrivalDateKnown: 1,
    _geoloc: { lat: 34, lng: -118 },
    ...record,
  });
  if (!parsed)
    throw new Error(`Fixture record ${JSON.stringify(record)} did not parse`);
  return parsed;
}

const vehicles = [
  vehicle({
    objectID: "civic-old",
    year: 2001,
    make: "Honda",
    model: "Civic",
    availableDateTs: 10,
  }),
  vehicle({
    objectID: "civic-new",
    year: 2015,
    make: "Honda",
    model: "Civic",
    availableDateTs: 30,
    state: "Ohio",
    stateAbbr: "OH",
  }),
  vehicle({
    objectID: "accord",
    year: 2008,
    make: "Honda",
    model: "Accord",
    availableDateTs: 20,
    yardTypes: ["full_service"],
  }),
  vehicle({
    objectID: "f150",
    year: 2010,
    make: "Ford",
    model: "F-150",
    availableDateTs: 40,
    color: "Red",
  }),
];

function ids(request: Record<string, unknown>): unknown[] {
  const hits = answerSearch(vehicles, request).result.hits;
  return Array.isArray(hits)
    ? hits.map((hit: unknown) =>
        typeof hit === "object" && hit !== null && "objectID" in hit
          ? hit.objectID
          : null,
      )
    : [];
}

describe("answerSearch", () => {
  test("matches every query word as a prefix and sorts by the replica", () => {
    expect(ids({ indexName: "vehicles_newest", query: "honda civ" })).toEqual([
      "civic-new",
      "civic-old",
    ]);
    expect(ids({ indexName: "vehicles_oldest", query: "honda civic" })).toEqual(
      ["civic-old", "civic-new"],
    );
    expect(ids({ indexName: "vehicles_year_asc", query: "honda" })).toEqual([
      "civic-old",
      "accord",
      "civic-new",
    ]);
    expect(ids({ indexName: "vehicles_newest", query: "f-150" })).toEqual([
      "f150",
    ]);
    expect(
      ids({ indexName: "vehicles_newest", query: "honda -accord" }),
    ).toEqual(["civic-new", "civic-old"]);
  });

  test("applies facet, numeric and expression filters", () => {
    expect(
      ids({
        indexName: "vehicles_newest",
        facetFilters: [["yardTypes:full_service"]],
      }),
    ).toEqual(["accord"]);
    expect(
      ids({
        indexName: "vehicles_newest",
        facetFilters: [["state:Ohio", "make:Ford"]],
      }),
    ).toEqual(["f150", "civic-new"]);
    expect(
      ids({
        indexName: "vehicles_newest",
        numericFilters: ["year>=2005", "year<=2012"],
      }),
    ).toEqual(["f150", "accord"]);
    expect(
      ids({ indexName: "vehicles_newest", filters: 'NOT make:"Honda"' }),
    ).toEqual(["f150"]);
    expect(
      ids({
        indexName: "vehicles_newest",
        filters: '(make:"Ford" OR model:"Accord") AND year:2008 TO 2010',
      }),
    ).toEqual(["f150", "accord"]);
  });

  test("pages, counts facets and returns only the asked attributes", () => {
    const { result } = answerSearch(vehicles, {
      indexName: "vehicles_newest",
      query: "honda",
      hitsPerPage: 2,
      page: 1,
      facets: ["make", "year"],
      attributesToRetrieve: ["year"],
    });
    expect(result.nbHits).toBe(3);
    expect(result.nbPages).toBe(2);
    expect(result.hits).toEqual([{ objectID: "civic-old", year: 2001 }]);
    expect(result.facets).toEqual({
      make: { Honda: 3 },
      year: { "2001": 1, "2008": 1, "2015": 1 },
    });
    expect(result.facets_stats).toEqual({
      year: { min: 2001, max: 2015, avg: 2008, sum: 6024 },
    });
  });

  test("reads legacy string params", () => {
    expect(
      ids({ indexName: "vehicles_newest", params: "query=ford&hitsPerPage=5" }),
    ).toEqual(["f150"]);
  });
});

describe("answerAlgoliaRequest", () => {
  test("answers a multi-query body with one result per request", () => {
    const answer = answerAlgoliaRequest(
      vehicles,
      new URL("https://x-dsn.algolia.net/1/indexes/*/queries"),
      {
        requests: [
          { indexName: "vehicles_newest", query: "ford" },
          { indexName: "vehicles_newest", query: "honda", hitsPerPage: 0 },
        ],
      },
    );
    expect(answer.queries.map(({ query, nbHits }) => [query, nbHits])).toEqual([
      ["ford", 1],
      ["honda", 3],
    ]);
  });

  test("recognizes every Algolia API host", () => {
    for (const host of [
      "abc-dsn.algolia.net",
      "abc-1.algolianet.com",
      "insights.algolia.io",
      "algolia.net",
      "abc-dsn.algolia.net.",
      "ABC-2.AlgoliaNet.com",
    ])
      expect(isAlgoliaHost(new URL(`https://${host}/1/x`))).toBe(true);
    expect(
      isAlgoliaHost(new URL("https://junkyardindex.com/api/search-key")),
    ).toBe(false);
    expect(isAlgoliaHost(new URL("https://notalgolia.net/"))).toBe(false);
  });
});
