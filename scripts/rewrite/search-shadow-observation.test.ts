import { expect, test } from "bun:test";
import {
  type ObservedGrant,
  projectShadowBatch,
} from "./search-shadow-observation";

const grant: ObservedGrant = {
  credential: "secured",
  tier: "free",
  hiddenSources: ["pyp"],
  visibleLimit: 24,
};
const page = {
  page: 0,
  hitsPerPage: 24,
  nbHits: 88,
  exhaustive: { nbHits: false },
  hits: [
    {
      objectID: "1FTPW14596K123456",
      _geoloc: { lat: 1, lng: 2 },
      locationName: "private",
      userToken: "private",
    },
    { objectID: "1FTPW14596K123457" },
  ],
};
const wire = {
  indexName: "vehicles",
  params: new URLSearchParams({
    query: "audi sq5",
    page: "2",
    hitsPerPage: "24",
    filters: 'yardTypes:self_service AND NOT source:"pyp"',
  }).toString(),
};
const panel = [
  {
    id: 1,
    indexName: "vehicles",
    query: "audi sq5",
    page: 2,
    hitsPerPage: 24,
    filters: "yardTypes:self_service",
  },
];
const observe = (
  requests: unknown[],
  results: unknown[],
  access: unknown = grant,
  templates: unknown = panel,
) =>
  projectShadowBatch({
    grant: access,
    templates,
    request: { requests },
    response: { results },
  });

test("pairs the complete answered page with its real ordinal, independently of the requested page", () => {
  const result = observe(
    [{ indexName: "vehicles", type: "facet", params: "facetName=model" }, wire],
    [{ facetHits: [] }, page],
  );
  expect(result).toEqual({
    kind: "observed",
    batchSize: 2,
    outsidePanel: 1,
    invalidPage: 0,
    receipts: [
      {
        template: 1,
        ordinal: 1,
        grant,
        effectivePage: 0,
        effectiveHitsPerPage: 24,
        total: 88,
        countPrecision: "estimated",
        orderedVins: ["1FTPW14596K123456", "1FTPW14596K123457"],
      },
    ],
  });
});

test("geo, user tokens, duplicate params, URL text and unreviewed terms never leave the projection", () => {
  for (const extra of [
    "aroundLatLng=1,2",
    "postalCode=12345",
    "userToken=private",
    "query=unreviewed@example.com",
    "filters=other",
  ]) {
    const result = observe(
      [{ ...wire, params: wire.params + "&" + extra }],
      [page],
    );
    expect(result).toMatchObject({
      kind: "observed",
      receipts: [],
      outsidePanel: 1,
    });
  }
  expect(observe([wire], [page], { ...grant, apiKey: "secret" }).kind).toBe(
    "unpaired-or-invalid",
  );
  expect(
    observe([wire], [page], grant, [{ ...panel[0], query: "private" }]).kind,
  ).toBe("unpaired-or-invalid");
  expect(
    observe([wire], [page], grant, [
      { ...panel[0], filters: 'locationName:"private"' },
    ]).kind,
  ).toBe("unpaired-or-invalid");
});

test("incomplete batches, malformed VINs, conflicting precision and duplicate cards cannot become evidence", () => {
  expect(observe([wire, wire], [page]).kind).toBe("unpaired-or-invalid");
  for (const bad of [
    { ...page, hits: [{ objectID: "private" }] },
    { ...page, exhaustiveNbHits: true },
    { ...page, hits: [page.hits[0], page.hits[0]] },
  ])
    expect(observe([wire], [bad])).toMatchObject({
      kind: "observed",
      receipts: [],
      invalidPage: 1,
    });
  expect(observe([wire], [{ ...page, exhaustive: undefined }])).toMatchObject({
    receipts: [{ countPrecision: "unknown" }],
  });
});

test("the physical browser client can observe an uncached answer once across repeated searches", async () => {
  const { liteClient } = await import("algoliasearch/dist/lite/builds/browser");
  const { SearchRequestMemo } =
    await import("../../src/lib/search-request-memo");
  const answers: ReturnType<typeof projectShadowBatch>[] = [];
  const calls: string[] = [];
  const client = liteClient("APP", "test-key", {
    requester: SearchRequestMemo.create({
      async send(request) {
        calls.push("one physical request");
        const content = JSON.stringify({ results: [page] });
        answers.push(
          projectShadowBatch({
            grant,
            templates: panel,
            request: JSON.parse(request.data ?? "{}"),
            response: JSON.parse(content),
          }),
        );
        return { status: 200, isTimedOut: false, content };
      },
    }),
  });
  const spec = {
    indexName: "vehicles",
    query: "audi sq5",
    page: 2,
    hitsPerPage: 24,
    filters: 'yardTypes:self_service AND NOT source:"pyp"',
  };
  const first = await client.search({ requests: [spec] });
  const cached = await client.search({ requests: [spec] });
  expect(cached).toEqual(first);
  expect(calls).toHaveLength(1);
  expect(answers).toMatchObject([
    {
      kind: "observed",
      receipts: [
        {
          template: 1,
          total: 88,
          orderedVins: ["1FTPW14596K123456", "1FTPW14596K123457"],
        },
      ],
    },
  ]);
});
