import { SearchUrlOrder } from "@junkyard-index/search/url";
import { createFileRoute, redirect } from "@tanstack/react-router";
import { createIsomorphicFn } from "@tanstack/react-start";
import { getRequestHeader } from "@tanstack/react-start/server";
import { Result, Schema } from "effect";

import { loadSavedSearches, type SavedSearchLoad } from "../saved-searches/client.ts";
import { loadBrowse } from "../search/browse.ts";
import { BrowseIndex } from "../search/browse-index.tsx";
import { loadInitialSearch } from "../search/guest-page.ts";
import { isCrawler, SearchAccess } from "../search/search-access.tsx";
import { searchHead } from "../search/metadata.ts";
import { ScrollToTop } from "../search/scroll-to-top.tsx";
import { GuestSearch } from "../search/guest-search.tsx";
import { type Preference, readLocation } from "../search/location.tsx";

const LocationHeader = Schema.Union([
  Schema.Struct({
    mode: Schema.Literal("auto"),
    zipCode: Schema.Null,
    lat: Schema.Null,
    lng: Schema.Null,
  }),
  Schema.Struct({
    mode: Schema.Literal("zip"),
    zipCode: Schema.String.check(Schema.isPattern(/^\d{5}$/)),
    lat: Schema.Finite.check(Schema.isBetween({ minimum: -90, maximum: 90 })),
    lng: Schema.Finite.check(Schema.isBetween({ minimum: -180, maximum: 180 })),
  }),
]);

const loadInitialLocation = createIsomorphicFn()
  .server((): Preference | null => {
    const raw = getRequestHeader("x-jyi-location");

    if (!raw) return null;

    try {
      const parsed: unknown = JSON.parse(decodeURIComponent(raw));

      return Result.getOrNull(Schema.decodeUnknownResult(LocationHeader)(parsed));
    } catch {
      return null;
    }
  })
  .client((): Preference | null => readLocation());

const loadInitialSavedIfPreloaded = createIsomorphicFn()
  .server(async (): Promise<SavedSearchLoad | undefined> => {
    if (!getRequestHeader("x-jyi-saved-searches")) return undefined;

    return loadSavedSearches();
  })
  .client(async (): Promise<SavedSearchLoad | undefined> => undefined);

function canonicalSearchQuery(searchStr: string): string {
  const input = new URLSearchParams(searchStr);
  const known = new URLSearchParams();

  for (const key of SearchUrlOrder.keys)
    for (const value of input.getAll(key)) known.append(key, value);

  const query = known.toString();

  return query ? "?" + query : "";
}

export const Route = createFileRoute("/search")({
  beforeLoad: ({ location }) => {
    if (new URLSearchParams(location.searchStr).has("customer_session_token")) {
      throw redirect({ href: "/search?subscription=success", statusCode: 307 });
    }
  },
  staleTime: 300_000,
  loader: async ({ abortController, location }) => {
    const crawler = isCrawler();

    if (crawler) {
      return {
        browse: await loadBrowse(abortController.signal),
        crawler,
        initialSearch: null,
        initialSaved: undefined,
        initialLocation: null,
      };
    }

    const queryString = canonicalSearchQuery(location.searchStr);

    const [browse, initialSearch, initialSaved, initialLocation] = await Promise.all([
      loadBrowse(abortController.signal),
      loadInitialSearch(queryString, abortController.signal),
      loadInitialSavedIfPreloaded(),
      Promise.resolve(loadInitialLocation()),
    ]);

    return { browse, crawler, initialSearch, initialSaved, initialLocation };
  },
  head: ({ match }) => searchHead(Object.keys(match.search).length > 0),
  component: Search,
});

function Search() {
  const { browse, crawler, initialSearch, initialSaved, initialLocation } = Route.useLoaderData();

  return (
    <>
      <section className="sr-only" aria-labelledby="search-heading">
        <h1 id="search-heading">Search salvage yard inventory</h1>
        <p>
          Search live donor vehicles across salvage yard networks by year, make, model and distance,
          then save a search to hear when a match arrives.
        </p>
      </section>
      <SearchAccess crawler={crawler} preloaded={initialSearch !== null}>
        <GuestSearch
          initialSearch={initialSearch}
          {...(initialSaved ? { initialSaved } : undefined)}
          initialLocation={initialLocation}
        />
      </SearchAccess>
      {browse && <BrowseIndex {...browse} />}
      <ScrollToTop />
    </>
  );
}
