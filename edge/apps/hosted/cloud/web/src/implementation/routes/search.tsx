import { createFileRoute, redirect } from "@tanstack/react-router";

import { loadBrowse } from "../search/browse.ts";
import { BrowseIndex } from "../search/browse-index.tsx";
import { isCrawler, SearchAccess } from "../search/search-access.tsx";
import { searchHead } from "../search/metadata.ts";
import { ScrollToTop } from "../search/scroll-to-top.tsx";
import { SearchPageSkeleton } from "../search/search-page-skeleton.tsx";

export const Route = createFileRoute("/search")({
  beforeLoad: ({ location }) => {
    if (new URLSearchParams(location.searchStr).has("customer_session_token")) {
      throw redirect({ href: "/search?subscription=success", statusCode: 307 });
    }
  },
  staleTime: 300_000,
  loader: async ({ abortController }) => ({
    browse: await loadBrowse(abortController.signal),
    crawler: isCrawler(),
  }),
  head: ({ match }) => searchHead(Object.keys(match.search).length > 0),
  component: Search,
});

function Search() {
  const { browse, crawler } = Route.useLoaderData();

  return (
    <>
      <section className="sr-only" aria-labelledby="search-heading">
        <h1 id="search-heading">Search salvage yard inventory</h1>
        <p>
          Search live donor vehicles across salvage yard networks by year, make, model and distance,
          then save a search to hear when a match arrives.
        </p>
      </section>
      <SearchAccess crawler={crawler}>
        <SearchPageSkeleton />
      </SearchAccess>
      {browse && <BrowseIndex {...browse} />}
      <ScrollToTop />
    </>
  );
}
