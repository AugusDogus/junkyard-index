import { createFileRoute } from "@tanstack/react-router";

import { searchHead } from "../search/metadata.ts";
import { ScrollToTop } from "../search/scroll-to-top.tsx";
import { SearchPageSkeleton } from "../search/search-page-skeleton.tsx";

export const Route = createFileRoute("/search")({
  head: ({ match }) => searchHead(Object.keys(match.search).length > 0),
  component: Search,
});

function Search() {
  return (
    <>
      <section className="sr-only" aria-labelledby="search-heading">
        <h1 id="search-heading">Search salvage yard inventory</h1>
        <p>
          Search live donor vehicles across salvage yard networks by year, make, model and distance,
          then save a search to hear when a match arrives.
        </p>
      </section>
      <SearchPageSkeleton />
      <ScrollToTop />
    </>
  );
}
