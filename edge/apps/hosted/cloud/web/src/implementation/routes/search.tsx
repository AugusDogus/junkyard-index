import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/search")({
  head: () => ({ meta: [{ title: "Search Salvage Yard Inventory | Junkyard Index" }] }),
  component: Search,
});

function Search() {
  return (
    <section aria-labelledby="search-heading">
      <h1 id="search-heading">Search salvage yard inventory</h1>
      <p>
        Search live donor vehicles across salvage yard networks by year, make, model and distance,
        then save a search to hear when a match arrives.
      </p>
    </section>
  );
}
