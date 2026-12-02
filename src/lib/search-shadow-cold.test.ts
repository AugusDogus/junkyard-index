import { expect, test } from "bun:test";
import helper from "algoliasearch-helper";
import { liteClient } from "algoliasearch/dist/lite/builds/browser";
import { SearchApiKey } from "~/server/search-api-key";
import { effectiveRequest } from "~/server/rewrite-candidate/request";
import { SEARCH_FILTER_FACETS } from "~/components/search/search-filter-options";
import { BrowserSearchKey } from "./browser-search-key";
import { withFullServiceCount } from "./full-service-search";
import { withSearchCountsCache } from "./search-counts-cache";
import { HiddenSources } from "./hidden-source";
import { SEARCH_CARD_ATTRIBUTES } from "./search-vehicles";
import { observeSearchRequester } from "./search-shadow-requester";
import type { ShadowSubmission } from "./search-shadow-batch";
import { z } from "zod/v4";

test("the production SDK retains a cold hits page and its first scroll with a scoped buyer grant", async () => {
  const start = "2026-12-03T00:00:00Z";
  const now = Date.parse(start) + 5000;
  const hidden = HiddenSources.of(["pyp"]);
  const issued = SearchApiKey.mint({
    parentApiKey: "fixture",
    visitor: "fixture",
    tier: "full",
    nowMs: now,
    hidden,
  });
  const keys = BrowserSearchKey.create(
    async () => Response.json(issued),
    () => now,
  );
  keys.prime(issued);
  const reports: ShadowSubmission[] = [];
  const done = Promise.withResolvers<void>();
  const wire = z.object({
    requests: z.array(
      z.object({ page: z.number().optional(), hitsPerPage: z.number() }),
    ),
  });
  const sdk = liteClient("APP", issued.apiKey, {
    requester: observeSearchRequester(
      {
        send: async (request) => {
          const batch = wire.parse(JSON.parse(request.data ?? ""));
          const results = batch.requests.map(({ page = 0, hitsPerPage }) => ({
            page,
            hitsPerPage,
            nbPages: 2,
            nbHits: 25,
            exhaustiveNbHits: true,
            processingTimeMS: 1,
            facets: {},
            hits: Array.from(
              { length: Math.min(hitsPerPage, page === 0 ? 24 : 1) },
              (_, i) => ({
                objectID: "1FTPW1459" + String(page * 24 + i).padStart(8, "0"),
              }),
            ),
          }));
          return {
            status: 200,
            isTimedOut: false,
            content: JSON.stringify({ results }),
          };
        },
      },
      {
        start,
        now: () => now,
        grantFor: keys.evidenceFor,
        schedule: (work) => work(),
        submit: async (report) => {
          reports.push(report);
          if (reports.length === 2) done.resolve();
        },
      },
    ),
  });
  const search = withFullServiceCount(
    withSearchCountsCache(HiddenSources.withSearchClient(hidden, sdk)),
  );
  const buyer = helper(search, "vehicles", {
    query: "",
    hitsPerPage: 24,
    disjunctiveFacets: [
      ...Object.values(SEARCH_FILTER_FACETS).map((f) => f.attribute),
      "yardTypes",
      "year",
    ],
    attributesToRetrieve: [...SEARCH_CARD_ATTRIBUTES],
    attributesToHighlight: [],
    attributesToSnippet: [],
    aroundLatLngViaIP: false,
    getRankingInfo: false,
    highlightPreTag: "__ais-highlight__",
    highlightPostTag: "__/ais-highlight__",
  });
  buyer.addDisjunctiveFacetRefinement("yardTypes", "self_service");
  await buyer.searchOnce({});
  buyer.setPage(1);
  await buyer.searchOnce({});
  await done.promise;
  expect(
    reports.map(
      (r) =>
        r.kind === "paired" && [r.pages.length, r.auxiliary, r.outsidePanel],
    ),
  ).toEqual([
    [1, 2, 0],
    [1, 0, 0],
  ]);
  for (const [i, report] of reports.entries()) {
    if (report.kind !== "paired" || !report.grant || !report.pages[0])
      throw Error("Missing projected buyer page");
    expect(report.grant).toMatchObject({
      credential: "secured",
      tier: "full",
      hiddenSources: ["pyp"],
    });
    expect(report.pages[0].request.facets).toContain("state");
    expect(report.pages[0].orderedVins).toHaveLength(i === 0 ? 24 : 1);
    expect(
      effectiveRequest(report.pages[0], report.grant.hiddenSources),
    ).toMatchObject({
      spec: { page: i, hitsPerPage: 24, service: "self_service" },
      hidden: ["pyp"],
    });
  }
});
