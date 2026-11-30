import { liteClient } from "algoliasearch/dist/lite/builds/browser";
import { createXhrRequester } from "@algolia/requester-browser-xhr";
import { addAbsolutePosition } from "instantsearch.js/es/lib/utils/hits-absolute-position";
import { z } from "zod/v4";
import { hydrateSearchClient } from "instantsearch.js/es/lib/utils/hydrateSearchClient";
import { SearchHitsCache } from "~/lib/search-hits-cache";
import {
  Configure,
  InstantSearch,
  useInfiniteHits,
  useInstantSearch,
} from "react-instantsearch";
import { createRoot } from "react-dom/client";
import { HiddenSourcesProvider } from "~/components/HiddenSourcesContext";
import { SearchResults } from "~/components/search/SearchResults";
import { browserSearchKey } from "~/lib/browser-search-key";
import { HiddenSources } from "~/lib/hidden-source";
import { SearchRequestMemo } from "~/lib/search-request-memo";
import {
  browserMounts,
  observeSearchRequester,
} from "~/lib/search-shadow-requester";
import {
  algoliaHitToSearchVehicle,
  type AlgoliaVehicleHit,
} from "~/lib/search-vehicles";

const fixtureHit = z.object({
  objectID: z.string(),
  source: z.string(),
  make: z.string(),
  model: z.string(),
  year: z.number(),
});
type FixtureHit = z.infer<typeof fixtureHit>;
const mode = location.search.slice(1);
const start = "2026-11-30T10:00:00Z";
const grant = {
  apiKey: "fixture",
  tier: ["virtual", "scroll", "next-page"].includes(mode)
    ? ("full" as const)
    : ("free" as const),
  expiresInSeconds: 6000,
  hiddenSources: [],
  credential: "secured" as const,
};
browserSearchKey.prime(grant);
let flush = Promise.withResolvers<void>();
const firstStored = Promise.withResolvers<void>();
const control = document.createElement("button");
control.textContent = "Flush";
function rotate() {
  browserSearchKey.prime({
    ...grant,
    apiKey: "replacement",
    expiresInSeconds: 7000,
  });
}
control.onclick = () => {
  if (mode === "rotated-after") rotate();
  flush.resolve();
};
document.body.append(control);
const requester = observeSearchRequester(createXhrRequester(), {
  start,
  now: () => Date.parse(start) + 1000,
  grantFor: browserSearchKey.evidenceFor,
  captureMounts: (key) =>
    browserMounts.dispatched(key ? browserSearchKey.generation(key) : null),
  grace: () => flush.promise,
  schedule: (work) => work(),
  submit: async (report) => {
    const output = document.createElement("output");
    output.textContent = JSON.stringify(report);
    document.body.append(output);
    firstStored.resolve();
  },
});
const client = liteClient("fixture", grant.apiKey, {
  requester: SearchRequestMemo.create(requester),
  hosts: [{ url: location.host, protocol: "http", accept: "readWrite" }],
});
const req = {
  indexName: "vehicles",
  page: 0,
  hitsPerPage: mode === "next-page" ? 24 : 48,
  query: "ford",
};
const send = (requests: (typeof req)[]) =>
  client.search<FixtureHit>({ requests });
const observed = (requests: (typeof req)[]) =>
  browserMounts.search(browserSearchKey.generation(), () => send(requests));

const widgetClient = {
  ...client,
  search<T>(
    input: Parameters<typeof client.search>[0],
    options?: Parameters<typeof client.search>[1],
  ) {
    return browserMounts.search(browserSearchKey.generation(), () =>
      client.search<T>(input, options),
    );
  },
};
function WidgetCards() {
  const { hits, currentPageHits } = useInfiniteHits<FixtureHit>();
  const { status } = useInstantSearch();
  return (
    <Cards
      hits={hits}
      current={currentPageHits}
      limit={24}
      ready={status === "idle"}
    />
  );
}

function Cards({
  hits,
  current,
  limit,
  ready = true,
}: {
  hits: AlgoliaVehicleHit[];
  current: object[];
  limit: 24 | null;
  ready?: boolean;
}) {
  const vehicles = hits.slice(0, limit ?? undefined).flatMap((hit) => {
    const vehicle = algoliaHitToSearchVehicle(hit);
    if (!vehicle) return [];
    browserMounts.mapHit(hit, vehicle);
    return [vehicle];
  });
  const observeCards = ready
    ? browserMounts.capturePage(current, hits, limit)
    : undefined;
  return (
    <SearchResults
      isLoading={false}
      staticPage={limit !== null}
      observeCards={observeCards}
      searchResult={{
        vehicles,
        totalCount: 48,
        page: 1,
        hasMore: false,
        searchTime: 1,
        locationsCovered: 0,
        locationsWithErrors: [],
      }}
    />
  );
}

async function run() {
  if (mode === "widget") {
    const root = document.createElement("main");
    document.body.append(root);
    createRoot(root).render(
      <HiddenSourcesProvider hidden={HiddenSources.none}>
        <InstantSearch indexName="vehicles" searchClient={widgetClient}>
          <Configure hitsPerPage={48} query="ford" />
          <WidgetCards />
        </InstantSearch>
      </HiddenSourcesProvider>,
    );
    return;
  }

  const previous = mode === "next-page" ? await observed([req]) : undefined;
  if (previous) {
    flush.resolve();
    await firstStored.promise;
    flush = Promise.withResolvers<void>();
  }
  if (mode === "memo" || mode === "mixed") await send([req]);
  const next =
    mode === "mixed"
      ? [req, { ...req, query: "toyota" }]
      : [{ ...req, page: previous ? 1 : 0 }];
  const search = observed(next);
  if (mode === "overlap") await observed(next);
  const response = await search;
  const page = response.results.at(-1);
  if (!page || !("hits" in page)) throw new Error("Missing fixture hits.");
  const liveHits = addAbsolutePosition<FixtureHit>(
    page.hits,
    page.page ?? 0,
    req.hitsPerPage,
  );
  const preceding = previous?.results[0];
  const allHits =
    preceding && "hits" in preceding
      ? [
          ...addAbsolutePosition<FixtureHit>(
            preceding.hits,
            0,
            req.hitsPerPage,
          ),
          ...liveHits,
        ]
      : liveHits;
  const state = { index: "vehicles", query: req.query, page: 0 };
  const owned = SearchHitsCache.create();
  owned.restore(sessionStorage);
  owned.write({ state, hits: { 0: liveHits } });
  const reopened = SearchHitsCache.create();
  reopened.restore(sessionStorage);
  const restored = reopened.read({ state })?.[0] ?? [];
  const cachedHits = allHits.map((hit, index) =>
    mode === "restored" || (mode === "mixed-model" && index === 20)
      ? (restored[index] ?? hit)
      : hit,
  );

  let current = liveHits;
  if (mode === "hydrated") {
    const hydration = { ...client };
    const params = { query: req.query, page: 0, hitsPerPage: req.hitsPerPage };
    hydrateSearchClient(hydration, {
      vehicles: {
        state,
        requestParams: [params],
        results: [
          {
            ...params,
            params: "",
            index: "vehicles",
            nbHits: 48,
            nbPages: 1,
            processingTimeMS: 1,
            exhaustiveNbHits: true,
            hits: fixtureHit
              .array()
              .parse(JSON.parse(JSON.stringify(page.hits))),
          },
        ],
      },
    });
    const seeded = (
      await hydration.search<FixtureHit>([{ indexName: "vehicles", params }])
    ).results[0];
    if (!seeded || !("hits" in seeded))
      throw new Error("Missing server-seeded page.");
    current = addAbsolutePosition<FixtureHit>(seeded.hits, 0, req.hitsPerPage);
  }
  const limit = grant.tier === "full" ? null : 24;
  if (mode === "rotated") rotate();
  if (mode === "late")
    await new Promise((resolve) => setTimeout(resolve, 3100));
  const root = document.createElement("main");
  if (mode === "hidden") root.style.visibility = "hidden";
  document.body.append(root);
  createRoot(root).render(
    <HiddenSourcesProvider hidden={HiddenSources.none}>
      <Cards current={current} hits={cachedHits} limit={limit} />
    </HiddenSourcesProvider>,
  );
}
void run().catch((error) => {
  document.body.dataset.error = String(error);
});
