import { createFileRoute } from "@tanstack/react-router";
import { Predicate } from "effect";
import { loadSavedSearches } from "../saved-searches/client.ts";
import { AccountSavedSearches } from "../saved-searches/page.tsx";

interface SavedSearchEditQuery {
  readonly from?: string;
  readonly focus?: string;
}

export const Route = createFileRoute("/saved-searches/$id/edit")({
  validateSearch: (input): SavedSearchEditQuery => ({
    ...(Predicate.isString(input.from) ? { from: input.from } : undefined),
    ...(Predicate.isString(input.focus) ? { focus: input.focus } : undefined),
  }),
  loader: async () => ({ saved: await loadSavedSearches() }),
  head: () => ({
    meta: [
      { title: "Edit saved search | Junkyard Index" },
      { name: "robots", content: "noindex, nofollow" },
      { name: "referrer", content: "no-referrer" },
    ],
  }),
  component: SavedSearch,
});

function SavedSearch() {
  const { id } = Route.useParams();
  const { saved } = Route.useLoaderData();

  return <AccountSavedSearches id={id} initialSaved={saved} />;
}
