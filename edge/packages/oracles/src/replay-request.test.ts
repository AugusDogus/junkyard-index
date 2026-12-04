import { expect, test } from "bun:test";
import { Effect } from "effect";
import { parseRecordedRequest } from "./replay-request.ts";

const parse = (filters: string) =>
  parseRecordedRequest("/1/indexes/vehicles/query", JSON.stringify({ filters }));

test("replays equivalent JSON and URL-encoded batch search parameters", () => {
  const numericFilters = ["year>=2013", "year<=2017"];
  const filters = "yardTypes:self_service";
  const json = { query: "Audi SQ5", hitsPerPage: 100, filters, numericFilters };

  const batch = (fields: typeof json | { params: string }) =>
    Effect.runSync(
      parseRecordedRequest(
        "/1/indexes/*/queries",
        JSON.stringify({
          requests: [{ indexName: "vehicles", ...fields }],
        }),
      ),
    );

  const explicit = batch(json);

  expect(explicit).toMatchObject({
    terms: ["audi", "sq5"],
    hitsPerPage: 100,
    service: "self_service",
    minimumYear: 2013,
    maximumYear: 2017,
  });
  expect(
    batch({
      params: new URLSearchParams({
        query: "Audi SQ5",
        hitsPerPage: "100",
        filters,
        numericFilters: JSON.stringify(numericFilters),
      }).toString(),
    }),
  ).toEqual(explicit);
});

test("preserves quoted operators, escaped quotes, and OR groups", () => {
  expect(
    Effect.runSync(
      parse(
        'locationName:"Parts AND More" AND (model:"Series \\"A\\"" OR model:"Other") AND availableDateTs >= 50',
      ),
    ),
  ).toMatchObject({
    yardNames: ["Parts AND More"],
    models: ['Series "A"', "Other"],
    earliestArrival: 50,
  });
});

test("rejects unsupported filters instead of dropping constraints", () => {
  for (const filter of [
    'make:"Ford" OR make:"Audi"',
    'make:"Ford" AND ',
    '(make:"Ford" OR model:"Ford")',
    "firstSeenAt > 5",
  ])
    expect(Effect.runSyncExit(parse(filter))._tag).toBe("Failure");
});

test("preserves radius in meters and each recorded source exclusion", () => {
  const params = {
    aroundLatLng: "12.34, -56.78",
    aroundRadius: "482803",
    filters: 'NOT source:"row52" AND yardTypes:self_service AND NOT source:pickapartva',
  };

  for (const body of [params, { params: new URLSearchParams(params).toString() }]) {
    const spec = Effect.runSync(
      parseRecordedRequest("/1/indexes/vehicles/query", JSON.stringify(body)),
    );

    expect(spec).toMatchObject({
      radius: { lat: 12.34, lng: -56.78, meters: 482803 },
      excludedSources: ["row52", "pickapartva"],
      service: "self_service",
    });
  }

  for (const invalid of [
    { ...params, aroundRadius: 0 },
    { ...params, aroundRadius: "all" },
    { aroundLatLng: "0,0" },
    { aroundRadius: 25 },
    { ...params, aroundLatLng: "91,2" },
    { ...params, aroundLatLng: " ,-1" },
    { ...params, filters: "NOT source:unknown_example" },
    { ...params, filters: "(NOT source:row52 OR NOT source:pyp)" },
  ]) {
    expect(
      Effect.runSyncExit(parseRecordedRequest("/1/indexes/vehicles/query", JSON.stringify(invalid)))
        ._tag,
    ).toBe("Failure");
  }
});
